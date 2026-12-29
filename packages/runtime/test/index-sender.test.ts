// A shard's changes on their way to the index buckets (docs/design/routing.md §3.3, §3.6, §3.7, #248): when a batch leaves,
// what a bucket that does not answer costs, what survives a crash, and the events that make a shard send everything
// again. The protocol itself is tested in packages/server/test/gidx.test.ts and checked by the model.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineSchema, defineTable, DIR_PROTOCOL, gidxBucketOf, gidxDigests, gidxKeyOf, globalIndexesOf, internalMutation, makeId, mutation, unsafeRef, v, type GlobalIndexClaimant } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { dirTest } from "../src/directory.ts";
import type { EmberConfig } from "../src/index.ts";
import { INDEX_SENDER, IndexSender } from "../src/index-sender.ts";
import { recordDeliveryEvent, setMetricsSink } from "../src/metrics.ts";
import { Shard } from "../src/shard.ts";
import { singletonCallsBetween, singletonTotals } from "../src/singletons.ts";
import { gidxStub } from "../src/stubs.ts";
import { byHand } from "./alarms.ts";
import { shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const N = 32;
const L = { p: DIR_PROTOCOL, n: N, incarnation: "inc-1" };
const SECRET = "directory-secret-of-the-tests";
const vars = env as unknown as { EMBER_GIDX: string | undefined; EMBER_DIRECTORY_SECRET: string | undefined };

const boxes = () => defineTable({ address: v.optional(v.string()), note: v.optional(v.string()) });
const schema = defineSchema({ tables: { boxes: boxes().index("by_address", ["address"], { global: true }) } });
const plain = defineSchema({ tables: { boxes: boxes().index("by_address", ["address"]) } });
const { id: IX } = globalIndexesOf(schema.manifest)[0]!;

type Db = { insert(t: string, d: unknown): string; patch(id: string, f: unknown): void; delete(id: string): void };
type Ctx = { db: Db; scheduler: { runAfter(ms: number, fn: unknown, args: unknown): string } };
const app = (ctx: unknown) => ctx as Ctx;
const functions = {
  boxes: {
    put: mutation({ args: { addresses: v.array(v.string()) }, handler: (ctx, a) => a.addresses.map((address) => app(ctx).db.insert("boxes", { address })) }),
    bare: mutation({ args: { n: v.number() }, handler: (ctx, a) => void Array.from({ length: a.n }, () => app(ctx).db.insert("boxes", {})) }),
    patch: mutation({ args: { id: v.string(), f: v.any() }, handler: (ctx, a) => void app(ctx).db.patch(a.id, a.f) }),
    del: mutation({ args: { id: v.string() }, handler: (ctx, a) => void app(ctx).db.delete(a.id) }),
    putAndLater: mutation({ args: { address: v.string(), ms: v.number() }, handler: (ctx, a) => (app(ctx).db.insert("boxes", { address: a.address }), void app(ctx).scheduler.runAfter(a.ms, unsafeRef<"mutation">("boxes:bare"), { n: 0 })) }),
    later: mutation({ args: { address: v.string() }, handler: (ctx, a) => void app(ctx).scheduler.runAfter(0, unsafeRef<"mutation">("boxes:fromJob"), a) }),
    fromJob: internalMutation({ args: { address: v.string() }, handler: (ctx, a) => void app(ctx).db.insert("boxes", { address: a.address }) }),
  },
};
/** Every shard that boots from now on runs this version. `own`: with an index of this name, which no other test's shards send. */
const deploy = (o: { build?: number; global?: boolean; own?: string } = {}) => {
  const its = o.own ? defineSchema({ tables: { boxes: boxes().index(o.own, ["address"], { global: true }) } }) : schema;
  setEmberConfig({ ...config, schema: o.global === false ? plain : its, functions, triggers: undefined, app: undefined } as unknown as EmberConfig);
  vars.EMBER_GIDX = o.build ? JSON.stringify({ [globalIndexesOf(its.manifest)[0]!.id]: o.build }) : undefined;
};

type Inner = { version: number; epoch: string; lastArmed: number | null | undefined; storedAlarm: number | null; armAlarm(): void; getMeta(k: string): string | null };
const inside = <T>(name: string, fn: (i: Inner, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(name), (i: Shard, s) => fn(i as unknown as Inner, s));
const sql = (name: string, q: string) => inside(name, (_i, s) => s.storage.sql.exec(q).toArray());
const waiting = async (name: string) => Number((await sql(name, "SELECT COUNT(*) AS n FROM _ember_gidx_out"))[0]!.n);
const run = async (name: string, fn: string, args: unknown): Promise<unknown> => {
  const r = await shardStub(name).mutation(name, `boxes:${fn}`, args, null);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
};
const fresh = (kind = "org") => `${kind}:${crypto.randomUUID().slice(0, 12)}`;
/** An address no other test uses. */
const addr = (x: string) => `${x}-${crypto.randomUUID().slice(0, 8)}@example.test`;
const bucketOf = (address: string) => gidxBucketOf(IX, gidxKeyOf([address]), N);

const lookup = async (address: string, build = 1): Promise<{ claimants: GlobalIndexClaimant[]; complete: boolean }> => {
  const d = await gidxDigests(SECRET);
  const r = await gidxStub(env as never, bucketOf(address)).gidxLookup({ ...L, b: bucketOf(address), index: IX, dk: await d.of(IX, gidxKeyOf([address])), build, check: d.check });
  if (!r.ok) throw new Error(r.message);
  return r;
};
const claims = async (address: string) => (await lookup(address)).claimants.map((c) => c.shard);
const until = <T>(fn: () => T | Promise<T>, timeout = 15_000): Promise<T> => vi.waitFor(fn, { timeout, interval: 25 });
const delivered = (name: string) => until(async () => expect(await waiting(name)).toBe(0));
/**
 * The lanes of the shard that wait after a failure are due now: the stored time is moved, and the sender told. For a test that is not about that wait, which
 * "its lane waits, longer after each failure …" and "is sent again after 2 s and one backoff …" see on real time.
 */
const backoffOver = (name: string) =>
  inside(name, (i, s) => {
    if (s.storage.sql.exec("UPDATE _ember_gidx_lanes SET next_at = 1 WHERE attempts > 0 AND next_at > ? RETURNING 1", Date.now()).toArray().length) (i as unknown as { gidx: { kick(): void } }).gidx.kick();
  });
/** What the walk of a build does with one shard: until it is done. */
const walked = (name: string, build: number) => until(async () => expect(await shardStub(name).gidxArm(name)).toEqual({ done: { [IX]: build }, refused: null }));

type Receive = Shard["gidxReceive"];
/** Every request of `org` to a bucket, seen or answered by the test instead. Other shards' lanes, left by the tests before, pass. */
function network(org: string, on: (a: Parameters<Receive>[0], pass: () => ReturnType<Receive>) => ReturnType<Receive>) {
  const real = Shard.prototype.gidxReceive;
  return vi.spyOn(Shard.prototype, "gidxReceive").mockImplementation(function (this: Shard, a) {
    const pass = () => real.call(this, a);
    return a.calls.some((c) => c.shard === org) ? on(a, pass) : pass();
  });
}

type Sender = { host: { sendsAs(): string | null; driver: { exec(q: string, ...p: unknown[]): { rows: Array<Record<string, unknown>> } } } };
/** Every call of a method of `org`'s sender goes through `on`, for a test that has to see in which order things happen, however slow the computer is. */
function around<A extends unknown[], R>(org: string, method: "deliver" | "loop" | "next" | "onChanges", on: (this: Sender, real: () => R, ...a: A) => R) {
  const its = IndexSender.prototype as unknown as Record<string, (this: Sender, ...a: A) => R>;
  const real = its[method]!;
  vi.spyOn(its, method).mockImplementation(function (this: Sender, ...a) {
    const go = () => real.apply(this, a);
    return this.host.sendsAs() === org ? on.call(this, go, ...a) : go();
  });
}
/** The lane of bucket `b` while it waits after a failure, read in the sender's own turn: a test that asks from outside may come too late. */
const failedLane = (s: Sender, b: number) =>
  s.host.driver.exec("SELECT next_at, hung, last_error FROM _ember_gidx_lanes WHERE b = ? AND next_at > 0", b).rows[0] as { next_at: number; hung: number; last_error: string } | undefined;
/** The lanes that the sender let go before the one that bucket `b` refused, once that one's wait was over, and until it went (`sent`, with its error). */
function overtaken(org: string, b: number) {
  const seen = { before: [] as number[][], sent: null as string | null };
  around(org, "next", function (real: () => { groups: Array<{ b: number }> }) {
    const lane = failedLane(this, b);
    const due = !!lane && !lane.hung && lane.next_at <= Date.now();
    const r = real();
    const lanes = r.groups.map((g) => g.b);
    if (seen.sent === null && lane && !lane.hung && lanes.includes(b)) seen.sent = lane.last_error;
    if (seen.sent === null && due && lanes.length) seen.before.push(lanes);
    return r;
  });
  return seen;
}
/** How long after its first failure the lane of bucket `b` was due again, and for how many turns of a 50 ms timer it then had not left. A computer that stands still is one turn. */
function secondCall(org: string, b: number) {
  const seen = { backoff: NaN, late: 0, stop: () => clearInterval(timer) };
  let due = Infinity;
  around(org, "deliver", async function (real: () => Promise<void>, to: number) {
    if (to !== b) return real();
    due = Infinity;
    const first = Number.isNaN(seen.backoff);
    await real();
    const lane = first && failedLane(this, b);
    if (lane) seen.backoff = (due = lane.next_at) - Date.now();
  });
  const timer = setInterval(() => void (Date.now() > due && seen.late++), 50);
  return seen;
}

/** Addresses of `n` buckets, one each, and one of another. */
const spread = (n: number) => {
  const one = new Map<number, string>();
  while (one.size <= n) for (const a of [addr("s")]) if (!one.has(bucketOf(a))) one.set(bucketOf(a), a);
  const [other, ...some] = [...one.values()].sort((x, y) => bucketOf(y) - bucketOf(x)) as [string, ...string[]];
  return { some, other };
};

beforeEach(() => {
  dirTest.layout = `buckets:${N}:${L.incarnation}`;
  vars.EMBER_DIRECTORY_SECRET = SECRET;
  deploy({ build: 1 });
});
afterEach(() => {
  vi.restoreAllMocks();
  dirTest.layout = undefined;
  vars.EMBER_DIRECTORY_SECRET = undefined;
  vars.EMBER_GIDX = undefined;
  setEmberConfig(config);
});

describe("from a commit to the bucket", () => {
  it("an insert, a key that moves, an edit that leaves it, a delete; also from a scheduled job", async () => {
    const [org, a, b, c] = [fresh(), addr("a"), addr("b"), addr("c")];
    const [id] = (await run(org, "put", { addresses: [a] })) as [string];
    await until(async () => expect(await claims(a)).toEqual([org]));
    await run(org, "patch", { id, f: { address: b } });
    await until(async () => expect([await claims(a), await claims(b)]).toEqual([[], [org]]));
    await delivered(org);
    await run(org, "patch", { id, f: { note: "x" } });
    expect(await waiting(org)).toBe(0);
    await run(org, "del", { id });
    await until(async () => expect(await claims(b)).toEqual([]));
    await run(org, "later", { address: c });
    await until(async () => expect(await claims(c)).toEqual([org]));
    // No commit wrote after its change record, which would have opened the transaction's guard again.
    expect((await shardStub(org).inspect()).stats).toMatchObject({ guardReopened: 0 });
  });

  it("two shards that claim one key are both there, and no delivery reaches a singleton", async () => {
    const [x, y, a] = [fresh(), fresh(), addr("a")];
    await run(x, "put", { addresses: [a] });
    await run(y, "put", { addresses: [a] });
    await until(async () => expect((await claims(a)).sort()).toEqual([x, y].sort()));
    const before = singletonTotals();
    await run(x, "put", { addresses: [addr("b")] });
    await delivered(x);
    expect(singletonCallsBetween(before, singletonTotals())).toEqual([]);
  });

  it("a burst of commits of one bucket is a few batches, one at a time, and at most one alarm", async () => {
    const org = fresh();
    let under = 0;
    let most = 0;
    const seen: number[] = [];
    network(org, async (a, pass) => {
      most = Math.max(most, ++under);
      seen.push(a.calls.reduce((n, c) => n + c.pairs.length, 0));
      try {
        return await pass();
      } finally {
        under--;
      }
    });
    const [first] = (await run(org, "put", { addresses: [addr("x")] })) as [string];
    await delivered(org);
    const same = Array.from({ length: 4000 }, (_, i) => `n${i}@example.test`).filter((x) => bucketOf(x) === 3).slice(0, 40);
    expect(same).toHaveLength(40);
    seen.length = 0;
    const alarm = await inside(org, (i) => i.storedAlarm);
    for (const address of same) await run(org, "patch", { id: first, f: { address } });
    await delivered(org);
    // 40 commits, 40 keys that came and 39 that went, in batches 200 ms apart.
    expect([seen.length < 20, most]).toEqual([true, 1]);
    expect(await claims(same[39]!)).toEqual([org]);
    expect(await inside(org, (i) => i.storedAlarm)).toBe(alarm);
  });
});

describe("a bucket that does not answer", () => {
  it("its lane waits, longer after each failure; the others go on; and the shard's `inspect` says so", async () => {
    const org = fresh();
    const a = addr("a");
    const down = bucketOf(a);
    let b = addr("b");
    while (bucketOf(b) === down) b = addr("b");
    let tries = 0;
    let up = false;
    network(org, async (x, pass) => {
      if (x.b !== down || up) return pass();
      tries++;
      throw new Error("the bucket is down");
    });
    /** Every alarm that the shard sets, and when it did. */
    const arms: Array<{ at: number; when: number }> = [];
    await inside(org, (_i, { storage }) => {
      const real = storage.setAlarm.bind(storage);
      storage.setAlarm = (at, o) => (arms.push({ at: Number(at), when: Date.now() }), real(at, o));
    });
    // The second call is not made while the test looks at the first.
    await byHand(shardStub(org), async () => {
      await run(org, "put", { addresses: [a, b] });
      await until(async () => expect(await claims(b)).toEqual([org]));
      await until(async () => expect(await sql(org, `SELECT attempts FROM _ember_gidx_lanes WHERE b = ${down}`)).toEqual([{ attempts: 1 }]));
      const next = Number((await sql(org, `SELECT next_at FROM _ember_gidx_lanes WHERE b = ${down}`))[0]!.next_at);
      const failed = (await shardStub(org).inspect()).globalIndexes![0]!.lastFailure!.at;
      expect(next - failed).toBeGreaterThanOrEqual(800);
      expect(next - failed).toBeLessThanOrEqual(1000);
      // The alarm of the first retry, and no request before it. The call's own, which stands for a crash, comes much later: it goes at the end of the run.
      // (Set when that time is over, it is the soonest there is.)
      await until(() => expect(arms.some((x) => x.at === Math.max(next, x.when + 1)), JSON.stringify({ next, arms })).toBe(true));
    });
    await until(() => expect(tries).toBeGreaterThan(2));
    expect((await shardStub(org).inspect()).globalIndexes).toEqual([{ index: "boxes.by_address", rows: true, build: 0, target: 1, waiting: 1, since: expect.any(Number), failing: 1, lastError: "Unavailable: the bucket is down", retried: 0, lastFailure: { at: expect.any(Number), reason: "threw", bucket: down, error: "Unavailable: the bucket is down" } }]);
    up = true;
    await backoffOver(org);
    await until(async () => expect(await claims(a)).toEqual([org]));
    await delivered(org);
    expect((await shardStub(org).inspect()).globalIndexes).toEqual([{ index: "boxes.by_address", rows: true, build: 1, target: 1, waiting: 0, since: null, failing: 0, lastError: null, retried: 1, lastFailure: { at: expect.any(Number), reason: "threw", bucket: down, error: "Unavailable: the bucket is down" } }]);
  });

  it("a crash with a delivery under way: the alarm of the commit's own turn sends it again", async () => {
    const [org, a] = [fresh(), addr("a")];
    let hang = true;
    network(org, (_a, pass) => (hang ? new Promise(() => {}) : pass()));
    await run(org, "put", { addresses: [a] });
    const at = await inside(org, (_i, s) => s.storage.getAlarm());
    expect(at! - Date.now()).toBeLessThanOrEqual(INDEX_SENDER.fallbackMs);
    hang = false;
    // The next instance does not wait for it: something is owed, and nobody is sending it.
    await inside(org, (_i, s) => s.abort("test: a crash")).catch(() => undefined);
    await shardStub(org).inspect();
    await until(async () => expect(await claims(a)).toEqual([org]), 5000);
  });

  it("a shard that is reset while the isolate imports the key does not stop the others", async () => {
    deploy({ build: 1, own: "by_address_2" });
    const [gone, org, a] = [fresh(), fresh(), addr("a")];
    for (const name of [gone, org]) await run(name, "bare", { n: 1 });
    vars.EMBER_DIRECTORY_SECRET = `${SECRET}-2`;
    const importKey = crypto.subtle.importKey.bind(crypto.subtle);
    let asked = 0;
    const spy = vi.spyOn(crypto.subtle, "importKey").mockImplementation((async (...x: Parameters<typeof importKey>) => {
      // The first one's key never comes: its shard is reset.
      if (!asked++) await new Promise(() => {});
      return importKey(...x);
    }) as never);
    for (const name of [gone, org]) await evictDurableObject(shardStub(name));
    await run(gone, "put", { addresses: [addr("x")] });
    await until(() => expect(asked).toBe(1));
    await inside(gone, (_i, s) => s.abort("test: a crash")).catch(() => undefined);
    await run(org, "put", { addresses: [a] });
    await delivered(org);
    spy.mockRestore();
  });

  it("while a delivery is under way the alarm behind it stays where it is, whatever else arms", async () => {
    const org = fresh();
    network(org, () => new Promise(() => {}));
    await run(org, "put", { addresses: [addr("a")] });
    const at = await inside(org, (i) => i.storedAlarm!);
    await sleep(50);
    await inside(org, (i) => i.armAlarm());
    expect(await inside(org, (i) => i.storedAlarm)).toBe(at);
  });

  it("buckets that hang hold two slots, not every one: a bucket that answers is reached at once", async () => {
    const [org, { some, other }] = [fresh(), spread(16)];
    const { timeoutMs, openMs } = INDEX_SENDER;
    // The calls here never settle. One that was given up must not count as open for 30 s: on a slow computer the lanes are tried again
    // before the lines below do it, and then no more of them would leave in that time.
    INDEX_SENDER.timeoutMs = INDEX_SENDER.openMs = 700;
    try {
      const down = new Set(some.map(bucketOf));
      network(org, (a, pass) => (down.has(a.b) ? new Promise(() => {}) : pass()));
      // Counted where a slot is taken and given back: the bucket does not see when the sender gives a call up.
      let [hung, most, over] = [0, 0, 0];
      // How many of those calls were over as the commit of `other` was made, and as its call left.
      const overAt: number[] = [];
      around(org, "onChanges", (real: () => boolean) => (overAt.push(over), real()));
      around(org, "deliver", async (real: () => Promise<void>, b: number) => {
        if (!down.has(b)) return overAt.push(over), real();
        most = Math.max(most, ++hung);
        try {
          await real();
        } finally {
          hung--;
          over++;
        }
      });
      await run(org, "put", { addresses: some });
      const failing = async () => (await shardStub(org).inspect()).globalIndexes[0]!.failing;
      await until(async () => expect(await failing()).toBe(16));
      // Their waits are over, all at once: 16 lanes to try, and each try is the whole time-out.
      await sql(org, "UPDATE _ember_gidx_lanes SET next_at = 1 WHERE attempts > 0");
      await inside(org, (i) => (i as unknown as { gidx: { kick(): void } }).gidx.kick());
      await until(() => expect(hung).toBeGreaterThan(0));
      most = hung;
      overAt.length = 0;
      await run(org, "put", { addresses: [other] });
      await until(async () => expect(await claims(other)).toEqual([org]));
      // It waited for none of them.
      expect(overAt.slice(0, 2)).toEqual([overAt[0], overAt[0]]);
      expect(most).toBe(2);
    } finally {
      Object.assign(INDEX_SENDER, { timeoutMs, openMs });
    }
  });

  it("a bucket that refused a delivery hears of it again in time, however many others hang", async () => {
    const [org, { some, other }] = [fresh(), spread(16)];
    const { timeoutMs, openMs } = INDEX_SENDER;
    // As above: the calls never settle, and must not count as open for 30 s, or no more than two of the 16 lanes are tried again.
    INDEX_SENDER.timeoutMs = INDEX_SENDER.openMs = 700;
    try {
      const down = new Set(some.map(bucketOf));
      let refused = false;
      network(org, async (a, pass) => {
        if (down.has(a.b)) return new Promise(() => {});
        if (refused) return pass();
        refused = true;
        return { ok: false, code: "DirectoryBusy", reason: "deliveries", message: "busy", retryAfterMs: 1000 } as unknown as Awaited<ReturnType<Receive>>;
      });
      await run(org, "put", { addresses: some });
      await until(async () => expect((await shardStub(org).inspect()).globalIndexes[0]!.failing).toBe(16));
      // 16 lanes to try now, two at a time: 5.6 s, and all of them due before the one that was refused.
      await sql(org, "UPDATE _ember_gidx_lanes SET next_at = 1 WHERE attempts > 0");
      // It goes first once its wait is over, and at most waits for a call under way.
      const seen = overtaken(org, bucketOf(other));
      await run(org, "put", { addresses: [other] });
      await until(() => expect(seen.sent !== null || seen.before.length > 0).toBe(true));
      expect(seen.before).toEqual([]);
      await until(async () => expect(await claims(other)).toEqual([org]));
    } finally {
      Object.assign(INDEX_SENDER, { timeoutMs, openMs });
    }
  });

  it("refused lanes leave two slots free: a commit to a bucket that is well does not wait for 16 slow ones", async () => {
    const [org, { some, other }] = [fresh(), spread(16)];
    const slow = new Set(some.map(bucketOf));
    let [first, under, most] = [true, 0, 0];
    let end = () => {};
    const over = new Promise<void>((r) => (end = r));
    network(org, async (a, pass) => {
      if (!slow.has(a.b)) return pass();
      if (first) return { ok: false, code: "DirectoryBusy", reason: "deliveries", message: "busy", retryAfterMs: 0 } as unknown as Awaited<ReturnType<Receive>>;
      most = Math.max(most, ++under);
      await over;
      under--;
      return pass();
    });
    await run(org, "put", { addresses: some });
    await until(async () => expect((await shardStub(org).inspect()).globalIndexes[0]!.failing).toBe(16));
    first = false;
    await sql(org, "UPDATE _ember_gidx_lanes SET next_at = 1 WHERE attempts > 0");
    await inside(org, (i) => (i as unknown as { gidx: { kick(): void } }).gidx.kick());
    // They have all the slots that they may.
    await until(() => expect(under).toBeGreaterThanOrEqual(INDEX_SENDER.lanes - INDEX_SENDER.fresh));
    await run(org, "put", { addresses: [other] });
    await until(async () => expect(await claims(other)).toEqual([org]), 3_000);
    expect(most).toBe(INDEX_SENDER.lanes - INDEX_SENDER.fresh);
    end();
    await delivered(org);
  });

  it.each(["old", "secret"])("an answer `%s` is a refusal: its lane is not one of those that hang", async (why) => {
    const [org, a] = [fresh(), addr("a")];
    let up = false;
    network(org, async (x, pass) => (up ? pass() : ({ ok: true, replies: x.calls.map(() => ({ ok: false, why })) } as unknown as Awaited<ReturnType<Receive>>)));
    await run(org, "put", { addresses: [a] });
    await until(async () => expect(await sql(org, "SELECT hung, last_error FROM _ember_gidx_lanes WHERE attempts > 0")).toEqual([{ hung: 0, last_error: expect.stringContaining(`${why}: `) }]));
    up = true;
    await backoffOver(org);
    await until(async () => expect(await claims(a)).toEqual([org]));
  });

  it.each([["hung", 2000], ["cut off", 200]])("a run starts no failing lane that could outlast it (%s): the commits to a bucket that answers do not wait for one", async (_what, first) => {
    const [org, { some, other }] = [fresh(), spread(3)];
    const { timeoutMs, openMs, runMs, firstMs } = INDEX_SENDER;
    Object.assign(INDEX_SENDER, { timeoutMs: 1500, openMs: 2000, runMs: 2000, firstMs: first });
    try {
      const down = some.map(bucketOf);
      let hung = 0;
      network(org, (a, pass) => (down.includes(a.b) ? (hung++, new Promise(() => {})) : pass()));
      await run(org, "put", { addresses: some });
      await until(async () => expect((await shardStub(org).inspect()).globalIndexes[0]!.failing).toBe(3));
      // Only those three are cut off: with 200 ms for the bucket that answers, too, one slow answer costs its lane a backoff, and that is no wait for another one.
      INDEX_SENDER.firstMs = INDEX_SENDER.timeoutMs;
      // Counted in turns of a timer, and not by the clock: a computer that stands still for a second is one turn, and a slow answer is none.
      let [turns, most] = [0, 0];
      // Whether a run goes on, how many calls to a bucket that is down, and whether pairs wait whose call has not left, of a lane that did not fail itself.
      let [runs, calls, waits] = [false, 0, false];
      around(org, "loop", (real: () => Promise<void>) => ((runs = true), real().finally(() => (runs = false))));
      around(org, "onChanges", (real: () => boolean) => (waits = real()));
      around(org, "deliver", async (real: () => Promise<void>, b: number) => {
        if (!down.includes(b)) return (waits = false), (turns = 0), real();
        calls++;
        await real().finally(() => calls--);
      });
      const timer = setInterval(() => (most = Math.max(most, (turns = waits && runs && calls ? turns + 1 : 0))), 50);
      // A commit each 100 ms keeps a run going, and one lane's wait ends every 700 ms: also in the last 1.5 s of each run.
      const [t0, before] = [Date.now(), hung];
      await sql(org, `UPDATE _ember_gidx_lanes SET next_at = CASE b ${down.map((b, i) => `WHEN ${b} THEN ${t0 + 700 * (i + 1)}`).join(" ")} END WHERE attempts > 0`);
      try {
        const [id] = (await run(org, "put", { addresses: [other] })) as [string];
        const mine = Array.from({ length: 4000 }, (_, i) => `r${i}-${org}@example.test`).filter((x) => bucketOf(x) === bucketOf(other));
        for (let i = 0; Date.now() < t0 + 7000; i++) {
          await run(org, "patch", { id, f: { address: mine[i]! } });
          await until(async () => expect(await claims(mine[i]!)).toEqual([org]));
        }
      } finally {
        clearInterval(timer);
      }
      // The 200 ms between two calls of a lane are 4 turns. With calls that outlast their run they were 21 to 24.
      expect(most).toBeGreaterThan(0);
      expect(most).toBeLessThan(10);
      // They are tried all the same.
      expect(hung - before).toBeGreaterThanOrEqual(3);
    } finally {
      Object.assign(INDEX_SENDER, { timeoutMs, openMs, runMs, firstMs });
    }
  });

  it("a commit of a lane that waits after a failure does not put the alarm of its retry off", async () => {
    const [org, a] = [fresh(), addr("a")];
    let up = false;
    network(org, async (_a, pass) => {
      if (!up) throw new Error("the bucket is down");
      return pass();
    });
    await run(org, "put", { addresses: [a] });
    await until(async () => expect((await shardStub(org).inspect()).globalIndexes[0]).toMatchObject({ failing: 1 }));
    const same = Array.from({ length: 4000 }, (_, i) => `l${i}-${org}@example.test`).find((x) => bucketOf(x) === bucketOf(a))!;
    // The job makes the commit arm: before, 30 s from now. All in one turn, or the retry's time comes before the look at the alarm.
    const [at, alarm] = await inside(org, async (i, s) => {
      const at = Date.now() + 1400;
      s.storage.sql.exec("UPDATE _ember_gidx_lanes SET next_at = ? WHERE attempts > 0", at);
      up = true;
      expect(await (i as unknown as Shard).mutation(org, "boxes:putAndLater", { address: same, ms: 60_000 }, null)).toMatchObject({ ok: true });
      return [at, i.storedAlarm];
    });
    expect(alarm).toBeLessThanOrEqual(at + 100);
    await until(async () => expect([await claims(a), await claims(same)]).toEqual([[org], [org]]), 5000);
  });

  it("the time-out also covers the key's import, which may never settle", async () => {
    const [org, a] = [fresh(), addr("a")];
    const { timeoutMs } = INDEX_SENDER;
    INDEX_SENDER.timeoutMs = 300;
    deploy({ build: 1, own: "by_address_3" });
    vars.EMBER_DIRECTORY_SECRET = `${SECRET}-3`;
    const spy = vi.spyOn(crypto.subtle, "importKey").mockImplementation((() => new Promise(() => {})) as never);
    try {
      await run(org, "put", { addresses: [a] });
      await until(async () => expect((await shardStub(org).inspect()).globalIndexes[0]).toMatchObject({ failing: 1, lastError: "Unavailable: no answer in 0.3 s" }), 5000);
      spy.mockRestore();
      await backoffOver(org);
      await delivered(org);
    } finally {
      INDEX_SENDER.timeoutMs = timeoutMs;
    }
  });

  it("a shed delivery waits as long as the bucket says", async () => {
    const [org, a] = [fresh(), addr("a")];
    network(org, async () => ({ ok: false, code: "DirectoryBusy", reason: "deliveries", message: "busy", retryAfterMs: 45_000 }) as unknown as Awaited<ReturnType<Receive>>);
    await run(org, "put", { addresses: [a] });
    await until(async () => expect((await shardStub(org).inspect()).globalIndexes[0]).toMatchObject({ failing: 1, lastError: "DirectoryBusy: busy" }));
    const [lane] = await sql(org, "SELECT next_at FROM _ember_gidx_lanes");
    expect(Number(lane!.next_at) - Date.now()).toBeGreaterThan(40_000);
  });
});

describe("a call that does not come back (#706)", () => {
  const { firstMs, wellMs, timeoutMs, openMs, runPoints } = INDEX_SENDER;
  afterEach(() => {
    Object.assign(INDEX_SENDER, { firstMs, wellMs, timeoutMs, openMs, runPoints });
    setMetricsSink(null);
  });
  const said = async (org: string) => (await shardStub(org).inspect()).globalIndexes[0]!;
  const again = (org: string) => inside(org, (i) => (i as unknown as { gidx: { kick(): void } }).gidx.kick());
  /** The points of the deliveries of `org` that failed. */
  const points = (org: string) => {
    const seen: Array<{ blobs: unknown[]; doubles: number[] | undefined }> = [];
    setMetricsSink({ writeDataPoint: (p) => void (p?.blobs?.[4] === "delivery" && p.blobs[7] === org && seen.push({ blobs: p.blobs, doubles: p.doubles })) });
    return seen;
  };

  it("is sent again after 2 s and one backoff, and the shard and the metrics say so once it went through", async () => {
    const [org, a] = [fresh(), addr("a")];
    const seen = points(org);
    let calls = 0;
    network(org, (_a, pass) => (calls++ ? pass() : new Promise(() => {})));
    const second = secondCall(org, bucketOf(a));
    const t = Date.now();
    await run(org, "put", { addresses: [a] });
    await until(async () => expect(await claims(a)).toEqual([org]));
    expect(Date.now() - t).toBeGreaterThan(firstMs);
    second.stop();
    // The backoff is 1 s at most, and the call leaves as it ends. That the first one had 2 s is in the error below.
    expect([second.backoff > 0, second.backoff <= 1000, second.late < 10]).toEqual([true, true, true]);
    await delivered(org);
    const error = "Unavailable: no answer in 2 s";
    expect(await said(org)).toMatchObject({ waiting: 0, failing: 0, lastError: null, retried: 1, lastFailure: { reason: "time-out", bucket: bucketOf(a), error } });
    expect((await said(org)).lastFailure!.at - t).toBeGreaterThanOrEqual(firstMs - 50);
    expect(seen).toEqual([{ blobs: [expect.any(String), expect.any(String), "org", "boxes.by_address", "delivery", "time-out", "Unavailable", org, ""], doubles: [...new Array(12).fill(0), 1, bucketOf(a), 1, expect.any(Number)] }]);
    expect(seen[0]!.doubles![15]).toBeGreaterThanOrEqual(firstMs - 50);
    // Nothing is written for it: the lane is one at rest.
    expect(await sql(org, "SELECT attempts, next_at, last_error FROM _ember_gidx_lanes")).toEqual([{ attempts: 0, next_at: 0, last_error: null }]);
  });

  it("a bucket that refuses is named, too, with its reason", async () => {
    const [org, a] = [fresh(), addr("a")];
    const seen = points(org);
    let calls = 0;
    network(org, async (x, pass) => (calls++ ? pass() : ({ ok: true, replies: x.calls.map(() => ({ ok: false, why: "old" })) } as unknown as Awaited<ReturnType<Receive>>)));
    await run(org, "put", { addresses: [a] });
    await until(async () => expect((await said(org)).failing).toBe(1));
    await backoffOver(org);
    await delivered(org);
    expect(await said(org)).toMatchObject({ failing: 0, retried: 1, lastFailure: { reason: "refused", bucket: bucketOf(a), error: expect.stringContaining("old: ") } });
    expect(seen.map((p) => p.blobs.slice(5, 7))).toEqual([["refused", "old"]]);
  });

  it("a bucket that is only slow gets its time at the second attempt, beside 16 that hang, and from then on at the first", async () => {
    const [org, { some, other }] = [fresh(), spread(16)];
    const down = new Set(some.map(bucketOf));
    let calls = 0;
    network(org, async (a, pass) => {
      if (down.has(a.b)) return new Promise(() => {});
      calls++;
      await sleep(600);
      return pass();
    });
    // The 16 had the whole time, so they hang. They hold no connection any more after it: what those cost that still do is in gidx-model/sender.ts.
    Object.assign(INDEX_SENDER, { firstMs: 300, timeoutMs: 300, openMs: 300 });
    await run(org, "put", { addresses: some });
    await until(async () => expect((await said(org)).failing).toBe(16));
    Object.assign(INDEX_SENDER, { firstMs: 200, wellMs: 100, timeoutMs: 5000, openMs });
    await sql(org, "UPDATE _ember_gidx_lanes SET next_at = 1 WHERE attempts > 0");
    await again(org);
    const second = secondCall(org, bucketOf(other));
    const [id] = (await run(org, "put", { addresses: [other] })) as [string];
    // Cut off (it lands all the same, but the shard does not hear of it), a backoff, its answer: it waited for none of the calls that hang.
    await until(async () => expect((await said(org)).retried).toBe(1));
    second.stop();
    expect([calls, second.backoff > 0, second.backoff <= 1000, second.late < 10]).toEqual([2, true, true, true]);
    expect(await claims(other)).toEqual([org]);
    const same = Array.from({ length: 4000 }, (_, i) => `w${i}-${org}@example.test`).find((x) => bucketOf(x) === bucketOf(other))!;
    await run(org, "patch", { id, f: { address: same } });
    await until(async () => expect(await claims(same)).toEqual([org]));
    await until(async () => expect(await sql(org, `SELECT attempts FROM _ember_gidx_lanes WHERE b = ${bucketOf(other)}`)).toEqual([{ attempts: 0 }]));
    expect([calls, (await said(org)).retried]).toEqual([3, 1]);
  });

  it("many that were cut off leave a connection to the others, and go after one that a bucket refused", async () => {
    const [org, { some, other }] = [fresh(), spread(17)];
    const [shed, ...cut] = some as [string, ...string[]];
    const down = new Set(cut.map(bucketOf));
    // The first calls hold no connection any more by the time of the second ones.
    Object.assign(INDEX_SENDER, { firstMs: 150, timeoutMs: 1500, openMs: 150 });
    let [under, most, first] = [0, 0, true];
    /** As the shard makes them: two calls to two objects may arrive the other way round. */
    const order: number[] = [];
    network(org, async (a, pass) => {
      if (down.has(a.b)) {
        if (first) return new Promise(() => {});
        most = Math.max(most, ++under);
        return new Promise(() => {});
      }
      if (first && a.b === bucketOf(shed)) return { ok: false, code: "DirectoryBusy", reason: "deliveries", message: "busy", retryAfterMs: 60_000 } as unknown as Awaited<ReturnType<Receive>>;
      return pass();
    });
    // How many of the second calls were over as the commit of `other` was made, and as its call left.
    let over = 0;
    const overAt: number[] = [];
    around(org, "deliver", async function (real: () => Promise<void>, b: number) {
      if (!first) order.push(b);
      if (!first && b === bucketOf(other)) overAt.push(over);
      await real().finally(() => (over += first ? 0 : 1));
      // Nobody is tried again before all 17 failed: each is put off in the turn in which it did. One that hung twice is no longer one that was cut off.
      if (first) this.host.driver.exec("UPDATE _ember_gidx_lanes SET next_at = 1e15 WHERE attempts > 0");
    });
    await run(org, "put", { addresses: some });
    await until(async () => expect((await said(org)).failing).toBe(17));
    await sleep(200);
    INDEX_SENDER.openMs = openMs;
    first = false;
    around(org, "onChanges", (real: () => boolean) => (overAt.push(over), real()));
    await sql(org, `UPDATE _ember_gidx_lanes SET next_at = CASE b WHEN ${bucketOf(shed)} THEN 2 ELSE 1 END WHERE attempts > 0`);
    await again(org);
    // They have all the connections that they may.
    await until(() => expect(under).toBeGreaterThanOrEqual(INDEX_SENDER.connections - 1));
    overAt.length = 0;
    await run(org, "put", { addresses: [other] });
    await until(async () => expect(await claims(other)).toEqual([org]));
    // It waited for none of them.
    expect(overAt.slice(0, 2)).toEqual([overAt[0], overAt[0]]);
    expect(order[0]).toBe(bucketOf(shed));
    expect(most).toBe(INDEX_SENDER.connections - 1);
  });

  it("a refusal that comes after the shard gave the call up still puts its lane first, and only that", async () => {
    const [org, { some, other }] = [fresh(), spread(16)];
    const down = new Set(some.map(bucketOf));
    Object.assign(INDEX_SENDER, { firstMs: 200, timeoutMs: 1500 });
    const at: number[] = [];
    let refuse = () => {};
    const late = new Promise<void>((r) => (refuse = r));
    network(org, async (a, pass) => {
      if (down.has(a.b)) return new Promise(() => {});
      if (at.push(Date.now()) > 1) return pass();
      await late;
      at[0] = Date.now();
      return { ok: false, code: "DirectoryBusy", reason: "deliveries", message: "busy", retryAfterMs: 1500 } as unknown as Awaited<ReturnType<Receive>>;
    });
    // The bucket refuses as soon as the shard gave the call up: before that lane's own backoff can end, however slow the computer is.
    let cut: ReturnType<typeof failedLane>;
    around(org, "deliver", async function (real: () => Promise<void>, b: number) {
      await real();
      if (b === bucketOf(other) && !cut) (cut = failedLane(this, b)), refuse();
    });
    const seen = overtaken(org, bucketOf(other));
    await run(org, "put", { addresses: [other] });
    await until(() => expect(cut).toMatchObject({ hung: 1, last_error: "Unavailable: no answer in 0.2 s" }));
    await run(org, "put", { addresses: some });
    await until(() => expect(seen.sent !== null || seen.before.length > 0).toBe(true));
    // It waits as long as the bucket asked for, and then goes before the 16, which hold every slot: not in turn with them.
    expect(seen).toEqual({ before: [], sent: "DirectoryBusy: busy" });
    await until(async () => expect(await claims(other)).toEqual([org]));
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(1490);
  });

  it("a run writes so many points at most", async () => {
    const [org, { some }] = [fresh(), spread(5)];
    const seen = points(org);
    INDEX_SENDER.runPoints = 2;
    network(org, async () => ({ ok: false, code: "DirectoryBusy", reason: "deliveries", message: "busy", retryAfterMs: 60_000 }) as unknown as Awaited<ReturnType<Receive>>);
    await run(org, "put", { addresses: some });
    await until(async () => expect((await said(org)).failing).toBe(5));
    expect(seen).toHaveLength(2);
  });

  it("the points go under the sample rate", () => {
    const doubles: Array<number[] | undefined> = [];
    setMetricsSink({ writeDataPoint: (p) => void doubles.push(p?.doubles) });
    const e = { shard: "org:a", index: "boxes.by_address", bucket: 7, reason: "threw", errorCode: "Unavailable", attempts: 2, durationMs: 5 } as const;
    recordDeliveryEvent({ EMBER_METRICS_SAMPLE: "0.25" }, e, () => 0.3);
    expect(doubles).toEqual([]);
    recordDeliveryEvent({ EMBER_METRICS_SAMPLE: "0.25" }, e, () => 0.2);
    expect(doubles).toEqual([[...new Array(12).fill(0), 4, 7, 2, 5]]);
  });
});

describe("an alarm turn that takes long", () => {
  /** The next alarm turn of `org` goes on, as with an action that runs in it, until the answered function is called. */
  const long = (org: string) =>
    inside(org, (i) => {
      const o = i as unknown as { authEventsTurn(): Promise<void>; gidx: { turn: unknown } };
      const real = o.authEventsTurn.bind(o);
      let end = () => {};
      const over = new Promise<void>((r) => (end = r));
      o.authEventsTurn = async () => ((o.authEventsTurn = real), await over);
      return { end: () => inside(org, () => end()), running: () => inside(org, () => o.gidx.turn !== null) };
    });

  it("what is due as it begins is sent, and so is a lane whose wait ends during it", async () => {
    const [org, a] = [fresh(), addr("a")];
    await run(org, "bare", { n: 1 });
    const turn = await long(org);
    const at: boolean[] = [];
    network(org, async (_a, pass) => {
      at.push(await turn.running());
      return at.length < 3 ? ({ ok: false, code: "DirectoryBusy", reason: "deliveries", message: "busy", retryAfterMs: 0 } as unknown as Awaited<ReturnType<Receive>>) : pass();
    });
    await run(org, "put", { addresses: [a] });
    // Refused, again as the turn begins 1 s later, and taken 2 s after that: one turn, still running.
    await until(async () => expect(await claims(a)).toEqual([org]), 8_000);
    expect([at, await turn.running()]).toEqual([[false, true, true], true]);
    await turn.end();
    await until(async () => expect(await turn.running()).toBe(false));
  });

  it("its runs together make no more calls than one run may, and the next turn goes on", async () => {
    const [org, { some }] = [fresh(), spread(12)];
    const { runCalls } = INDEX_SENDER;
    let up = false;
    let calls = 0;
    network(org, async (_a, pass) => {
      if (!up) throw new Error("the bucket is down");
      calls++;
      return pass();
    });
    await run(org, "put", { addresses: some });
    await until(async () => expect((await shardStub(org).inspect()).globalIndexes[0]!.failing).toBe(12));
    const turn = await long(org);
    try {
      INDEX_SENDER.runCalls = 5;
      up = true;
      await sql(org, "UPDATE _ember_gidx_lanes SET next_at = 1 WHERE attempts > 0");
      await inside(org, (_i, s) => s.storage.setAlarm(Date.now()));
      await until(() => expect(calls).toBeGreaterThanOrEqual(5));
      await sleep(1_000);
      // Those that one step takes leave together.
      const during = calls;
      expect([during < 12, await turn.running()]).toEqual([true, true]);
      await sleep(500);
      expect(calls).toBe(during);
      await turn.end();
      await delivered(org);
    } finally {
      INDEX_SENDER.runCalls = runCalls;
    }
  });

  it("with nothing to send it sets no timer", async () => {
    const org = fresh();
    await run(org, "put", { addresses: [addr("a")] });
    await delivered(org);
    const turn = await long(org);
    await inside(org, (_i, s) => s.storage.setAlarm(Date.now()));
    await until(async () => expect(await turn.running()).toBe(true));
    await sleep(INDEX_SENDER.paceMs + 100);
    expect(await inside(org, (i) => (i as unknown as { gidx: { turn: object } }).gidx.turn)).toEqual({ calls: 0, points: 0, timer: undefined });
    await turn.end();
  });
});

describe("the alarm of a shard with nothing to send", () => {
  /** Every alarm that fires in the shard while `fn` runs. */
  const alarms = async (name: string, fn: () => Promise<unknown>) => {
    const real = Shard.prototype.alarm;
    let n = 0;
    const spy = vi.spyOn(Shard.prototype, "alarm").mockImplementation(function (this: Shard, ...a) {
      if ((this as unknown as { shardName: string }).shardName === name) n++;
      return real.apply(this, a);
    });
    try {
      await fn();
      return n;
    } finally {
      spy.mockRestore();
    }
  };

  it.each([1, undefined])("the one behind the last run fires once, and sets no other (build %s)", async (build) => {
    const org = fresh();
    const { fallbackMs } = INDEX_SENDER;
    INDEX_SENDER.fallbackMs = 400;
    try {
      deploy(build ? { build } : {});
      await run(org, "put", { addresses: [addr("a")] });
      if (build) await delivered(org);
      expect(await alarms(org, () => sleep(2500))).toBeLessThanOrEqual(1);
      // Nor does one that something else set.
      expect(await alarms(org, async () => (await inside(org, (_i, s) => s.storage.setAlarm(Date.now())), await sleep(1500)))).toBe(1);
      const next = await inside(org, (_i, s) => s.storage.getAlarm());
      // The hourly maintenance is all that is left.
      expect(next === null || next - Date.now() > 60_000).toBe(true);
    } finally {
      INDEX_SENDER.fallbackMs = fallbackMs;
    }
  });

  it("while a restore is prepared it has none, and one that is refused sends what waits", async () => {
    const [org, a] = [fresh(), addr("a")];
    await run(org, "bare", { n: 1 });
    let refuse = () => {};
    await inside(org, (i) => {
      (i as unknown as { fenceBeforeRestore: () => Promise<void> }).fenceBeforeRestore = () => new Promise((_, no) => (refuse = () => no(new Error("the bucket cannot be reached"))));
    });
    const mark = (await shardStub(org).bookmarks(org))[0]?.bookmark ?? "mark";
    const prepared = inside(org, (i) => (i as unknown as Shard).restorePrepare(org, mark, "t").then(() => "prepared", (e: Error) => e.message));
    await until(async () => expect(await inside(org, (i) => (i as unknown as { restoring: string | null }).restoring)).not.toBeNull());
    await run(org, "put", { addresses: [a] });
    expect(await alarms(org, async () => (await inside(org, (i) => ((i.lastArmed = undefined), i.armAlarm())), await sleep(1500)))).toBeLessThanOrEqual(1);
    expect(await waiting(org)).toBe(1);
    await inside(org, () => refuse());
    expect(await prepared).toContain("cannot be reached");
    await until(async () => expect(await claims(a)).toEqual([org]), 3000);
  });
});

describe("a step that throws", () => {
  type Sender = { gidx: { busy: { well: number; hung: number; refused: number }; source: Record<"resend" | "call", (...a: unknown[]) => unknown> } };
  const sender = <T>(name: string, fn: (g: Sender["gidx"]) => T) => inside(name, (i) => fn((i as unknown as Sender).gidx));
  /** `what` throws until the function it answers is called; how often it was tried. */
  const broken = async (name: string, what: "resend" | "call") => {
    let tries = 0;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const undo = await sender(name, ({ source }) => {
      const real = source[what];
      source[what] = () => {
        tries++;
        throw new Error("simulated");
      };
      return () => void (source[what] = real);
    });
    return { tries: () => tries, undo: () => sender(name, undo) };
  };

  it("a page of a resend that cannot be read: tried again after 1 s, then 2; no slot is lost, and the commits' pairs go on", async () => {
    const [org, a] = [fresh(), addr("a")];
    await run(org, "put", { addresses: [addr("x")] });
    await delivered(org);
    const page = await broken(org, "resend");
    // Every bucket forgot the shard: each lane owes its resend.
    await sql(org, "UPDATE _ember_gidx_state SET build = 0, since = 1");
    for (let i = 0; i < 12; i++) await run(org, "put", { addresses: [addr("b")] });
    await run(org, "put", { addresses: [a] });
    await delivered(org);
    await sleep(2000);
    expect([page.tries() >= 2 && page.tries() <= 3, await sender(org, (g) => ({ ...g.busy }))]).toEqual([true, { well: 0, hung: 0, refused: 0 }]);
    await page.undo();
    await walked(org, 1);
    expect(await claims(a)).toEqual([org]);
  });

  it("a run that cannot read what to send: the same, and nothing is lost", async () => {
    const [org, a] = [fresh(), addr("a")];
    await run(org, "bare", { n: 1 });
    const call = await broken(org, "call");
    await run(org, "put", { addresses: [a] });
    for (let i = 0; i < 12; i++) await run(org, "put", { addresses: [addr("b")] });
    await sleep(2300);
    expect([call.tries() >= 2 && call.tries() <= 4, await sender(org, (g) => ({ ...g.busy }))]).toEqual([true, { well: 0, hung: 0, refused: 0 }]);
    await call.undo();
    await until(async () => expect(await claims(a)).toEqual([org]));
  });
});

describe("held back", () => {
  it("no build is named: the pairs wait, nothing is sent and no alarm runs for them; the version that names one sends them", async () => {
    const [org, a] = [fresh(), addr("a")];
    deploy();
    let sent = 0;
    network(org, (_x, pass) => (sent++, pass()));
    await run(org, "put", { addresses: [a] });
    await sleep(300);
    expect([sent, await waiting(org), await inside(org, (i) => (i as unknown as { gidx: { nextAt(n: number): number | null } }).gidx.nextAt(Date.now() + INDEX_SENDER.fallbackMs))]).toEqual([0, 1, null]);
    deploy({ build: 1 });
    await evictDurableObject(shardStub(org));
    await walked(org, 1);
    expect(await claims(a)).toEqual([org]);
  });

  it("without the secret a mutation does not fail, and the shard says it once", async () => {
    const [org, a] = [fresh(), addr("a")];
    vars.EMBER_DIRECTORY_SECRET = undefined;
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await run(org, "put", { addresses: [a] });
    await run(org, "put", { addresses: [addr("b")] });
    await sleep(50);
    expect(said.mock.calls.filter(([m]) => String(m).includes(`${org}: EMBER_DIRECTORY_SECRET`))).toHaveLength(1);
    expect([await waiting(org), (await shardStub(org).gidxArm(org)).done]).toEqual([2, { [IX]: 0 }]);
    vars.EMBER_DIRECTORY_SECRET = SECRET;
    await evictDurableObject(shardStub(org));
    await walked(org, 1);
    expect(await claims(a)).toEqual([org]);
  });

  it("an environment without index buckets keeps nothing and sends nothing", async () => {
    dirTest.layout = undefined;
    const org = fresh();
    await run(org, "put", { addresses: [addr("a")] });
    expect(await sql(org, "SELECT name FROM sqlite_master WHERE name LIKE '\\_ember\\_gidx%' ESCAPE '\\'")).toEqual([]);
  });
});

describe("everything again", () => {
  it("a deploy that adds the index: a shard with 1,200 rows sends them, and is done with the build only then", async () => {
    const org = fresh();
    const some = Array.from({ length: 1200 }, (_, i) => `${org}-${i}@example.test`);
    deploy({ global: false });
    await run(org, "put", { addresses: some.slice(0, 600) });
    await run(org, "put", { addresses: some.slice(600) });
    deploy({ build: 7 });
    await evictDurableObject(shardStub(org));
    expect((await shardStub(org).gidxArm(org)).done).toEqual({ [IX]: 0 });
    // Mutations go on meanwhile.
    const late = addr("late");
    await run(org, "put", { addresses: [late] });
    await walked(org, 7);
    await delivered(org);
    for (const a of [some[0]!, some[599]!, some[1199]!, late]) expect((await lookup(a, 7)).claimants.map((c) => c.shard)).toEqual([org]);
  });

  it("a deploy that removes the index leaves nothing of it in the shard", async () => {
    const org = fresh();
    await run(org, "put", { addresses: [addr("a")] });
    await delivered(org);
    deploy({ global: false });
    await evictDurableObject(shardStub(org));
    await run(org, "put", { addresses: [addr("b")] });
    for (const t of ["out", "lanes", "state", "job"]) expect(await sql(org, `SELECT * FROM _ember_gidx_${t}`)).toEqual([]);
  });

  it("a restore: every bucket hears of it before `restoreFinish` answers, and a row it undid is no claimant any more", async () => {
    const [org, kept, undone] = [fresh(), addr("kept"), addr("undone")];
    await run(org, "put", { addresses: [kept] });
    await delivered(org);
    const [id] = (await run(org, "put", { addresses: [undone] })) as [string];
    await until(async () => expect(await claims(undone)).toEqual([org]));
    await inside(org, (_i, s) => void ((s.storage as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => "undo"));
    const mark = (await shardStub(org).bookmarks(org))[0]!.bookmark;
    const p = await shardStub(org).restorePrepare(org, mark, "t");
    // What a restore to before `undone` leaves.
    await inside(org, (_i, s) => {
      s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'");
      s.storage.sql.exec("DELETE FROM boxes WHERE _id = ?", id);
    });
    await evictDurableObject(shardStub(org));
    const opened = new Set<number>();
    network(org, async (a, pass) => {
      const r = await pass();
      if (r.ok && a.calls.some((c, i) => c.kind === "open" && r.replies[i]!.ok)) opened.add(a.b);
      return r;
    });
    await shardStub(org).restoreFinish(org, { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark: mark, label: "t" });
    expect(opened.size).toBe(N);
    await walked(org, 1);
    await until(async () => expect([await claims(kept), await claims(undone)]).toEqual([[org], []]));
  });

  it("another epoch than the one the shard's state names (a restore by an older runtime): the same", async () => {
    const [org, a] = [fresh(), addr("a")];
    await run(org, "put", { addresses: [a] });
    await delivered(org);
    await inside(org, (_i, s) => void s.storage.sql.exec("UPDATE _ember_rt_meta SET v = 'another' WHERE k = 'epoch'"));
    await evictDurableObject(shardStub(org));
    const opened = new Set<number>();
    network(org, (x, pass) => {
      if (x.calls.some((c) => c.kind === "open")) opened.add(x.b);
      return pass();
    });
    await walked(org, 1);
    expect([opened.size, await claims(a)]).toEqual([N, [org]]);
  });

  it("a bucket that lost its data: the shard's next batch there sends all of that bucket's keys again", async () => {
    const org = fresh();
    const same = Array.from({ length: 4000 }, (_, i) => `${org}-${i}@example.test`).filter((x) => bucketOf(x) === 9).slice(0, 3);
    await run(org, "put", { addresses: same.slice(0, 2) });
    await delivered(org);
    await runInDurableObject(gidxStub(env as never, 9), (_i: Shard, s) => {
      for (const t of ["", "_sources", "_indexes"]) s.storage.sql.exec(`DELETE FROM _ember_gidx${t}`);
    });
    await run(org, "put", { addresses: same.slice(2) });
    await until(async () => expect((await Promise.all(same.map(claims))).flat()).toEqual([org, org, org]));
  });
});

describe("an import", () => {
  it("writes its pairs with its rows and takes a version, which a restart keeps; no resend", async () => {
    const [org, before, a, b] = [fresh(), addr("before"), addr("a"), addr("b")];
    await run(org, "put", { addresses: [before] });
    await delivered(org);
    const epoch = await inside(org, (i) => i.epoch);
    const v0 = await inside(org, (i) => i.version);
    expect(await shardStub(org).importBegin(org, { tables: ["boxes"] })).toMatchObject({ ok: true });
    const ids = [makeId("boxes", 5, Math.random), makeId("boxes", 6, Math.random)];
    const r = await shardStub(org).importBatch(org, { table: "boxes", docs: [{ _id: ids[0], _creationTime: 5, address: a }, { _id: ids[1], _creationTime: 6, address: b }] });
    expect(r).toMatchObject({ ok: true, value: { written: 2, invalid: [] } });
    await until(async () => expect([await claims(a), await claims(b)]).toEqual([[org], [org]]));
    expect(await shardStub(org).importBatch(org, { table: "boxes", deletes: [ids[0]!] })).toMatchObject({ ok: true });
    await until(async () => expect(await claims(a)).toEqual([]));
    await delivered(org);
    expect(await shardStub(org).importFinish(org)).toMatchObject({ ok: true });
    // Two steps had pairs. The state goes with the new epoch: nothing is owed.
    expect(await inside(org, (i) => [i.epoch === epoch, i.version])).toEqual([false, v0 + 2]);
    let sent = 0;
    network(org, (_a, pass) => (sent++, pass()));
    await evictDurableObject(shardStub(org));
    expect(await inside(org, (i) => i.version)).toBe(v0 + 2);
    expect((await shardStub(org).gidxArm(org)).done).toEqual({ [IX]: 1 });
    await sleep(300);
    expect([sent, await claims(before)]).toEqual([0, [org]]);
    // The next commit is above it.
    await run(org, "put", { addresses: [a] });
    await until(async () => expect(await claims(a)).toEqual([org]));
  });

  it("a request of a plan does so in one step, also the first one, which writes the table again (#223)", async () => {
    const [org, before, a, b] = [fresh(), addr("before"), addr("a"), addr("b")];
    await run(org, "put", { addresses: [before] });
    await delivered(org);
    const v0 = await inside(org, (i) => i.version);
    const box = (at: number, address: string) => ({ _id: makeId("boxes", at, Math.random), _creationTime: at, address });
    const load = () => shardStub(org).importLoad(org, { plan: "p", number: 1, tables: [{ table: "boxes", docs: [box(5, a)] }, { table: "boxes", docs: [box(6, b)] }] });
    for (let i = 0; i < 2; i++) expect(await load()).toMatchObject({ ok: true, value: { state: "applied" } });
    await until(async () => expect([await claims(before), await claims(a), await claims(b)]).toEqual([[org], [org], [org]]));
    await delivered(org);
    await evictDurableObject(shardStub(org));
    expect([await inside(org, (i) => i.version), (await shardStub(org).gidxArm(org)).done]).toEqual([v0 + 1, { [IX]: 1 }]);
  });

  it("a later step has an alarm behind its delivery, as a commit has", async () => {
    const [org, a, b] = [fresh(), addr("a"), addr("b")];
    const step = async (at: number, address: string) =>
      expect(await shardStub(org).importBatch(org, { table: "boxes", docs: [{ _id: makeId("boxes", at, Math.random), _creationTime: at, address }] })).toMatchObject({ ok: true });
    expect(await shardStub(org).importBegin(org, { tables: ["boxes"] })).toMatchObject({ ok: true });
    await step(5, a);
    await delivered(org);
    // The alarm behind that delivery has fired: if another is left, it is far away.
    const left = await inside(org, (i) => {
      (i as unknown as { gidx: { fallback: number } }).gidx.fallback = 0;
      i.armAlarm();
      return (i.storedAlarm ?? Infinity) - Date.now();
    });
    expect(left).toBeGreaterThan(2 * INDEX_SENDER.fallbackMs);
    let answer = () => {};
    const hangs = new Promise<void>((r) => (answer = r));
    network(org, async (_a, pass) => (await hangs, pass()));
    await step(6, b);
    expect(((await inside(org, (_i, s) => s.storage.getAlarm())) ?? Infinity) - Date.now()).toBeLessThanOrEqual(INDEX_SENDER.fallbackMs);
    answer();
    await delivered(org);
    expect(await claims(b)).toEqual([org]);
  });
});

describe("a table that a backfill's last step converts to another storage format", () => {
  it("is read anew: the sender forgets how it was stored, and a resend in progress starts over", async () => {
    const org = fresh();
    await run(org, "put", { addresses: [addr("a")] });
    await delivered(org);
    const known = await inside(org, (i) => {
      const s = i as unknown as { engine: { backfillStep: unknown }; backfillTurn(): void; gidx: { source: { storages: Map<string, unknown> } } };
      const before = s.gidx.source.storages.size;
      s.engine.backfillStep = () => ({ done: true, processed: 0, indexReady: false, compacted: ["boxes"] });
      s.backfillTurn();
      return [before, s.gidx.source.storages.size];
    });
    expect(known).toEqual([1, 0]);
  });

  it("a migration, which may write its rows in another format: a resend in progress starts over in the same transaction, so that no cut keeps an old place", async () => {
    const org = fresh();
    await run(org, "put", { addresses: [addr("m")] });
    await delivered(org);
    await inside(org, (_i, s) => void s.storage.sql.exec("INSERT OR REPLACE INTO _ember_gidx_job (one, index_id, b, build, cursor, open) VALUES (1, ?, NULL, 1, 5, NULL)", IX));
    const more = defineTable({ address: v.optional(v.string()), note: v.optional(v.string()), extra: v.optional(v.string()) });
    setEmberConfig({ ...config, schema: defineSchema({ tables: { boxes: more.index("by_address", ["address"], { global: true }) } }), functions, triggers: undefined, app: undefined } as unknown as EmberConfig);
    const seen: unknown[] = [];
    const boot = IndexSender.prototype.boot;
    // The first step after the migration's transaction.
    vi.spyOn(IndexSender.prototype, "boot").mockImplementation(function (this: IndexSender, migrated) {
      const { host } = this as unknown as { host: { driver: { exec(q: string): { rows: unknown[] } } } };
      if (migrated) seen.push(...host.driver.exec("SELECT index_id, cursor FROM _ember_gidx_job").rows);
      return boot.call(this, migrated);
    });
    await evictDurableObject(shardStub(org));
    await run(org, "bare", { n: 1 });
    expect(seen).toEqual([{ index_id: IX, cursor: null }]);
  });
});

describe("killed at a step (§5)", () => {
  const kill = (stub: DurableObjectStub<Shard>) => runInDurableObject(stub, (_i: Shard, s) => s.abort("test: a crash")).catch(() => undefined);
  const wake = (name: string) => shardStub(name).inspect();

  it("the shard, after the bucket applied a batch and before it heard so: it sends it again, and nothing is there twice or missing", async () => {
    const [org, a, b] = [fresh(), addr("a"), addr("b")];
    let applied = 0;
    network(org, async (_a, pass) => {
      const r = await pass();
      return ++applied === 1 ? new Promise(() => {}) : r;
    });
    const [id] = (await run(org, "put", { addresses: [a] })) as [string];
    await until(() => expect(applied).toBe(1));
    expect(await waiting(org)).toBe(1);
    await kill(shardStub(org));
    await wake(org);
    await delivered(org);
    expect((await lookup(a)).claimants).toEqual([{ shard: org, ids: [id], more: false }]);
    await run(org, "patch", { id, f: { address: b } });
    await until(async () => expect([await claims(a), await claims(b)]).toEqual([[], [org]]));
  });

  it("the shard, after the ack: it sends nothing again", async () => {
    const [org, a] = [fresh(), addr("a")];
    await run(org, "put", { addresses: [a] });
    await delivered(org);
    let sent = 0;
    network(org, (_a, pass) => (sent++, pass()));
    await kill(shardStub(org));
    await wake(org);
    await sleep(300);
    expect([sent, await claims(a)]).toEqual([0, [org]]);
  });

  it("the bucket, in the middle of a batch: it keeps nothing of it, and gets it again", async () => {
    const [org, a] = [fresh(), addr("a")];
    const bucket = gidxStub(env as never, bucketOf(a));
    await lookup(a);
    let died = 0;
    await runInDurableObject(bucket, (i: Shard, s) => {
      const { gidx } = (i as unknown as { dir: { gidx: { receive(m: unknown): unknown } } }).dir;
      const real = gidx.receive.bind(gidx);
      gidx.receive = (m) => {
        const r = real(m);
        died++;
        s.abort("test: a crash");
        return r;
      };
    });
    const has = (_i: Shard, s: DurableObjectState) => s.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_gidx_sources WHERE shard = ?", org).one().n;
    let next = () => {};
    const looked = new Promise<void>((r) => (next = r));
    network(org, async (_a, pass) => {
      // Its next call waits until the object that came after was looked at.
      if (died) await looked;
      return pass();
    });
    await run(org, "put", { addresses: [a] });
    await until(() => expect(died).toBe(1));
    expect(await runInDurableObject(gidxStub(env as never, bucketOf(a)), has)).toBe(0);
    next();
    await until(async () => (await backoffOver(org), expect(await claims(a)).toEqual([org])));
    expect(died).toBe(1);
  });

  it("the shard, again and again during a resend of several pages: it ends, with every row in its bucket", async () => {
    const org = fresh();
    // Eight pages of 500. A page needs an answer of each bucket, so the 231 answers before the sixth kill are seven at most.
    const some = Array.from({ length: 4000 }, (_, i) => `${org}-${i}@example.test`);
    deploy({ global: false });
    await run(org, "put", { addresses: some });
    deploy({ build: 7 });
    let kills = 0;
    let answers = 0;
    // A page is a call to each of up to 32 buckets, and one cut off starts over: the kills are further and further apart.
    network(org, async (_a, pass) => {
      const r = await pass();
      if (kills < 6 && ++answers >= 11 * (kills + 1)) {
        [kills, answers] = [kills + 1, 0];
        await kill(shardStub(org));
        return new Promise(() => {});
      }
      return r;
    });
    await evictDurableObject(shardStub(org));
    await until(async () => expect((await shardStub(org).gidxArm(org).catch(() => null))?.done).toEqual({ [IX]: 7 }), 60_000);
    expect(kills).toBe(6);
    await delivered(org);
    const found = await Promise.all(some.map((a) => lookup(a, 7)));
    expect(found.filter((r) => r.claimants.length !== 1 || r.claimants[0]!.shard !== org)).toEqual([]);
  }, 90_000);

  it("requests that arrive a second time, after newer ones and after a new epoch, change nothing", async () => {
    const [org, a, b] = [fresh(), addr("a"), addr("b")];
    const sent: Array<Parameters<Receive>[0]> = [];
    const spy = network(org, (x, pass) => (sent.push(structuredClone(x)), pass()));
    const [id] = (await run(org, "put", { addresses: [a] })) as [string];
    await delivered(org);
    await run(org, "patch", { id, f: { address: b } });
    await delivered(org);
    await inside(org, (_i, s) => void s.storage.sql.exec("UPDATE _ember_rt_meta SET v = 'another' WHERE k = 'epoch'"));
    await evictDurableObject(shardStub(org));
    await walked(org, 1);
    await delivered(org);
    spy.mockRestore();
    for (const x of sent) await gidxStub(env as never, x.b).gidxReceive(x);
    expect([await claims(a), await claims(b)]).toEqual([[], [org]]);
    await run(org, "del", { id });
    await until(async () => expect(await claims(b)).toEqual([]));
  });

  it("an import that is never finished: what it wrote is found, and the shard owes nothing", async () => {
    const [org, before, a] = [fresh(), addr("before"), addr("a")];
    await run(org, "put", { addresses: [before] });
    await delivered(org);
    expect(await shardStub(org).importBegin(org, { tables: ["boxes"] })).toMatchObject({ ok: true });
    expect(await shardStub(org).importBatch(org, { table: "boxes", docs: [{ _id: makeId("boxes", 5, Math.random), _creationTime: 5, address: a }] })).toMatchObject({ ok: true });
    await kill(shardStub(org));
    await wake(org);
    await until(async () => expect([await claims(before), await claims(a)]).toEqual([[org], [org]]));
    // The bucket has them before its answer is back at the shard, which owes them until then.
    await delivered(org);
    expect((await shardStub(org).gidxArm(org)).done).toEqual({ [IX]: 1 });
  });
});

describe("the cost", () => {
  it("rows written in the shard and in the bucket for one row with one global index (§3.10)", async () => {
    const cost = async (global: boolean) => {
      deploy({ global, build: 1 });
      const org = fresh();
      const [a, b, c] = Array.from({ length: 6000 }, (_, i) => `${org}-${i}@example.test`).filter((x) => bucketOf(x) === 11) as [string, string, string];
      const [id] = (await run(org, "put", { addresses: [a] })) as [string];
      const settled = async () => (global ? delivered(org) : undefined);
      await settled();
      let written = 0;
      if (global)
        await runInDurableObject(gidxStub(env as never, 11), (i: Shard) => {
          // Its calls alone: other tests' shards may still write to this bucket.
          const { gidx } = (i as unknown as { dir: { gidx: { receive(m: { shard: string }): unknown; driver: { exec(...a: unknown[]): { rowsWritten: number } } } } }).dir;
          const [receive, exec] = [gidx.receive.bind(gidx), gidx.driver.exec];
          let mine = false;
          gidx.driver.exec = (...x) => {
            const r = exec(...x);
            if (mine) written += r.rowsWritten;
            return r;
          };
          gidx.receive = (m) => {
            mine = m.shard === org;
            const r = receive(m);
            mine = false;
            return r;
          };
        });
      const out: Array<[shard: number, bucket: number]> = [];
      for (const step of [() => run(org, "patch", { id, f: { note: "y" } }), () => run(org, "patch", { id, f: { address: b } }), () => run(org, "put", { addresses: [c] }), () => run(org, "del", { id })]) {
        const w0 = (await shardStub(org).inspect()).rows.written;
        written = 0;
        await step();
        await settled();
        out.push([(await shardStub(org).inspect()).rows.written - w0, written]);
      }
      return out;
    };
    const [without, withIndex] = [await cost(false), await cost(true)];
    // An edit that leaves the key, a key that moves, an insert, a delete. In the bucket the entries, and the batch's mark.
    expect(withIndex.map(([shard, bucket], i) => [shard - without[i]![0], bucket])).toEqual([[0, 0], [4, 3], [2, 2], [2, 2]]);
  });
});
