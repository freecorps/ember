// The outcome of a leased action job whose shard was killed meanwhile (#566): reported through a new stub, sent again when
// the report failed, and never taken for another claim than its own. A kill is a real one, `ctx.abort()`.
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { action, defineApp, defineSchema, defineTable, EmberError, internalMutation, mutation, v } from "@freecorps/ember-server";
import { setEmberConfig, type ActionJobMessage } from "../src/config.ts";
import { readerLimits } from "../src/directory-reader.ts";
import { createEmberWorker, type Shard } from "../src/index.ts";
import type { ActionJobClaim, ActionJobOutcome } from "../src/shard.ts";
import { byHand } from "./alarms.ts";
import { shardStub, sleep, turns } from "./helpers.ts";
import { config } from "./worker.ts";

type Args = { s: string; label: string; fails?: boolean };
const args = { s: v.string(), label: v.string(), fails: v.optional(v.boolean()) };
/** What ran, as `<shard> <label>`, and when it ended. */
const ran: Array<{ what: string; at: number }> = [];
/** What happens on a shard while one of its actions runs. */
const during = new Map<string, () => Promise<unknown>>();
const act = async (_ctx: unknown, a: Args) => {
  await during.get(a.s)?.();
  ran.push({ what: `${a.s} ${a.label}`, at: Date.now() });
  if (a.fails) throw new Error("the action failed");
  return null;
};
const runs = (s: string) => ran.filter((r) => r.what.startsWith(`${s} `)).length;
/** The messages each shard sent to its Queue and nobody took yet. */
const sent = new Map<string, ActionJobMessage[]>();
const { crons: _c, triggers: _t, ...base } = config;
const app = {
  ...base,
  app: defineApp({}),
  schema: defineSchema({ tables: { docs: defineTable({ n: v.number() }) } }),
  functions: {
    t: {
      act: action({ args, handler: act }),
      short: action({ args, leaseMs: 1_000, handler: act }),
      three: action({ args, leaseMs: 3_000, handler: act }),
      long: action({ args, leaseMs: 20 * 60_000, handler: act }),
      die: internalMutation({ args: { s: v.string() }, handler: () => void objects.at(-1)!.abort("killed by the test") as never }),
      put: mutation({ args: { n: v.number() }, handler: (ctx, a) => void (ctx as unknown as { db: { insert(t: string, d: unknown): void } }).db.insert("docs", a) as never }),
    },
  },
  scheduler: { ...config.scheduler, backoffBaseMs: 20, maxAttempts: 2 },
  dispatchAction: async (_env: unknown, m: ActionJobMessage) => void sent.set(m.shard, [...(sent.get(m.shard) ?? []), m]),
};
/** The object `t.die` kills. */
const objects: DurableObjectState[] = [];

let worker: ReturnType<typeof createEmberWorker>;
const lines: string[] = [];
beforeAll(() => {
  for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  worker = createEmberWorker(app as never);
});
afterAll(() => {
  setEmberConfig(config);
  vi.restoreAllMocks();
});
beforeEach(() => void (lines.length = 0));

const until = async <T>(f: () => T | Promise<T>, ok: (x: T) => boolean): Promise<T> => {
  for (const end = Date.now() + 15_000; ; await sleep(20)) {
    const x = await f();
    if (ok(x) || Date.now() > end) return x;
  }
};
const inside = <T>(shard: string, f: (i: Shard, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Shard, s));
const kill = (shard: string) => inside(shard, (_i, s) => s.abort("killed by the test")).catch(() => undefined);
type Job = { state: string; attempts: number; run_at: number };
const jobOf = (shard: string, id: string) => inside(shard, (_i, s) => s.storage.sql.exec("SELECT state, attempts, run_at FROM _jobs WHERE job_id = ?", id).toArray()[0] as unknown as Job);
/** The next message `shard` sends. */
const next = async (shard: string): Promise<ActionJobMessage> => {
  const [m, ...rest] = await until(() => sent.get(shard) ?? [], (l) => l.length > 0);
  sent.set(shard, rest);
  return m!;
};
const put = async (shard: string, label: string, o: { fn?: string; fails?: boolean } = {}): Promise<ActionJobMessage> => {
  await shardStub(shard).enqueueJob(shard, { fn: o.fn ?? "t:act", args: { s: shard, label, ...(o.fails ? { fails: true } : {}) }, kind: "action" });
  return next(shard);
};
type Lease = { claimActionJobs(s: string, ids: string[]): Promise<ActionJobClaim[]>; settleActionJobs(s: string, o: ActionJobOutcome[]): Promise<{ stale: string[] }> };
const lease = (shard: string) => shardStub(shard) as unknown as Lease;
const claim = async (m: ActionJobMessage) => (await lease(m.shard).claimActionJobs(m.shard, [m.jobId]))[0]!;

type Call = { method: string; stub: number; shard: string; at: number; args: unknown[] };
/** The env with each stub numbered, and each lease RPC noted. `answer` may replace a call (`go` makes it). */
function through(answer: (c: Call, go: () => Promise<unknown>, nth: number) => unknown = (_c, go) => go()) {
  const calls: Call[] = [];
  let stubs = 0;
  const SHARD = {
    idFromName: (n: string) => env.SHARD.idFromName(n),
    get: (id: DurableObjectId) => {
      const stub = env.SHARD.get(id) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const n = ++stubs;
      return new Proxy(stub, {
        get: (t, k) => {
          if (typeof k !== "string" || !/^(claim|settle)ActionJobs?$/.test(k)) return Reflect.get(t, k);
          return async (...a: unknown[]) => {
            const c = { method: k, stub: n, shard: a[0] as string, at: Date.now(), args: a };
            calls.push(c);
            return answer(c, () => t[k]!(...a), calls.filter((x) => x.method === k && x.shard === c.shard).length);
          };
        },
      });
    },
  };
  const settles = (shard?: string) => calls.filter((c) => c.method.startsWith("settle") && (!shard || c.shard === shard));
  return { env: { ...env, SHARD }, calls, settles };
}
/** One Queue batch through the consumer. */
async function consume(msgs: ActionJobMessage[], e: unknown = env) {
  const t0 = Date.now();
  const got = msgs.map(() => "nothing");
  await worker.queue!({ queue: "ember-actions", messages: msgs.map((body, i) => ({ id: String(i), body, attempts: 1, timestamp: new Date(), ack: () => (got[i] = "ack"), retry: () => (got[i] = "retry") })) } as never, e as never, {} as never);
  return { got, ms: Date.now() - t0 };
}
const lost = () => new Error("Network connection lost.");
const notReported = () => lines.filter((l) => l.includes("could not report"));
const notTaken = () => lines.filter((l) => l.includes("not taken"));

describe("the shard is killed while its action runs", () => {
  it.each([
    ["ends well", false],
    ["fails", true],
  ])("an action that %s: its outcome arrives at once, not after its lease", async (_how, fails) => {
    const shard = `killed:${String(fails)}`;
    const m = await put(shard, "x", { fails });
    during.set(shard, async () => {
      during.delete(shard);
      await kill(shard);
    });
    expect((await consume([m])).got).toEqual(["ack"]);
    expect(notReported()).toEqual([]);
    if (!fails) expect(await jobOf(shard, m.jobId)).toMatchObject({ state: "success" });
    else {
      const again = await next(shard);
      expect(again).toMatchObject({ jobId: m.jobId, attempt: 2 });
      expect(await jobOf(shard, m.jobId)).toMatchObject({ state: "dispatched", attempts: 1 });
    }
    expect(runs(shard)).toBe(1);
  });

  it("a shard of the runtime before the batch RPCs: the same, one job at a time", async () => {
    const shard = "killed:one";
    const m = await put(shard, "x");
    during.set(shard, () => kill(shard));
    const { env: e } = through((c, go) => {
      if (c.method.endsWith("s")) throw new Error(`The RPC receiver does not implement the method "${c.method}".`);
      return go();
    });
    await consume([m], e);
    expect(await jobOf(shard, m.jobId)).toMatchObject({ state: "success" });
  });
});

describe("a report that fails is sent again", () => {
  it("its answer was lost and the job claimed again before the repeat: the later claim stands", async () => {
    const shard = "again:lost";
    const m = await put(shard, "x", { fails: true });
    let second: ActionJobClaim | undefined;
    const t = through(async (c, go, nth) => {
      if (c.method !== "settleActionJobs" || nth > 1) return go();
      await go();
      // The failure arrived: the job is retried, and another consumer has it by now.
      second = await claim(await next(shard));
      throw lost();
    });
    await consume([m], t.env);
    expect(second).toMatchObject({ run: true });
    expect(t.settles()).toHaveLength(2);
    expect(await jobOf(shard, m.jobId)).toEqual({ state: "claimed", attempts: 1, run_at: second!.leaseUntil });
    // Said once, and no error.
    expect(notTaken()).toHaveLength(1);
    expect(notTaken()[0]).toContain(`${m.jobId} (t:act)`);
    expect(notReported()).toEqual([]);
    // The claim that stands settles as ever.
    expect(await lease(shard).settleActionJobs(shard, [{ jobId: m.jobId, error: null, leaseUntil: second!.leaseUntil! }])).toEqual({ stale: [] });
    expect(await jobOf(shard, m.jobId)).toMatchObject({ state: "success", attempts: 2 });
  });

  it("its answer was lost and nothing happened since: taken once", async () => {
    const shard = "again:once";
    const m = await put(shard, "x");
    const t = through(async (c, go, nth) => {
      const r = await go();
      if (c.method === "settleActionJobs" && nth === 1) throw lost();
      return r;
    });
    expect((await consume([m], t.env)).got).toEqual(["ack"]);
    expect(await jobOf(shard, m.jobId)).toMatchObject({ state: "success", attempts: 1 });
    expect(runs(shard)).toBe(1);
  });

  it("shards that die through every try: four each, on new stubs, side by side, and no other job waits", async () => {
    const dying = ["again:a", "again:b", "again:c"];
    const fine = "again:fine";
    const msgs = await Promise.all([...dying, ...dying, fine].map((s, i) => put(s, String(i))));
    const t = through((c, go) => {
      if (c.method === "settleActionJobs" && dying.includes(c.shard)) throw lost();
      return go();
    });
    // Eight run at once: the last shard's jobs start behind these.
    const late = await Promise.all(Array.from({ length: 6 }, (_, i) => put(`again:late${i}`, "x")));
    const clock = turns();
    const { got, ms } = await consume([...msgs, ...late], t.env);
    clock.stop();
    expect(got.every((g) => g === "ack")).toBe(true);
    for (const s of dying) {
      const tries = t.settles(s);
      expect(tries.map((c) => (c.args[1] as unknown[]).length)).toEqual([2, 2, 2, 2]);
      expect(new Set(tries.map((c) => c.stub)).size).toBe(4);
    }
    expect(ms).toBeGreaterThan(4_250 * 0.75 - 50);
    // Side by side: one shard's tries take 107 turns at most, and three one after the other 191 at least.
    expect(clock.n).toBeLessThan(140);
    // The last try of each shard, among all calls. Every shard had its first one before that.
    const last = Math.min(...dying.map((s) => t.calls.indexOf(t.settles(s)[3]!)));
    for (const s of dying) expect(t.calls.indexOf(t.settles(s)[0]!)).toBeLessThan(last);
    // Every other job ran and was reported before the tries were over.
    for (const m of [msgs.at(-1)!, ...late]) {
      expect(t.settles(m.shard)).toHaveLength(1);
      expect(t.calls.indexOf(t.settles(m.shard)[0]!)).toBeLessThan(last);
      expect(await jobOf(m.shard, m.jobId)).toMatchObject({ state: "success" });
    }
    // What is left to the lease: said once per shard, with its jobs.
    expect(notReported()).toHaveLength(3);
    for (const m of msgs.slice(0, 6)) {
      expect(notReported().filter((l) => l.includes(m.jobId))).toHaveLength(1);
      expect(await jobOf(m.shard, m.jobId)).toMatchObject({ state: "claimed", attempts: 0 });
    }
  });

  it("an overloaded shard gets the last try only", async () => {
    const shard = "again:overloaded";
    const m = await put(shard, "x");
    const t = through((c, go, nth) => {
      if (c.method === "settleActionJobs" && nth === 1) throw Object.assign(new Error("Durable Object is overloaded."), { overloaded: true });
      return go();
    });
    await consume([m], t.env);
    const [first, second] = t.settles();
    expect(t.settles()).toHaveLength(2);
    expect(second!.at - first!.at).toBeGreaterThan(4_250 * 0.75 - 50);
    expect(await jobOf(shard, m.jobId)).toMatchObject({ state: "success" });
  });

  it("no try starts after the lease", async () => {
    const shard = "again:short";
    const m = await put(shard, "x", { fn: "t:three" });
    const t = through((c, go) => {
      if (c.method === "settleActionJobs") throw lost();
      return go();
    });
    const clock = turns();
    await consume([m], t.env);
    clock.stop();
    // The second wait ends 0.94 to 1.56 s in, the third after 3.19 s at the earliest: past the lease of 3 s.
    expect(t.settles().length).toBeLessThanOrEqual(3);
    expect(t.settles().length).toBeGreaterThanOrEqual(2);
    // And nobody waits for it: 63 turns.
    expect(clock.n).toBeLessThan(45);
    expect(notReported()).toHaveLength(1);
  });

  /** From now on the shard cannot write that job's row. */
  const unwritable = (shard: string, jobId: string) =>
    inside(shard, (_i, s) => void s.storage.sql.exec(`CREATE TRIGGER broken BEFORE UPDATE ON _jobs WHEN OLD.job_id = '${jobId}' BEGIN SELECT RAISE(ABORT, 'this row cannot be written'); END`));

  it("one outcome that the shard cannot write: the others are taken, and only it is sent again and named", async () => {
    const shard = "again:one-of-four";
    const ms: ActionJobMessage[] = [];
    for (const l of ["a", "b", "c", "d"]) ms.push(await put(shard, l, { fails: l === "d" }));
    const bad = ms[1]!;
    during.set(shard, async () => {
      during.delete(shard);
      await unwritable(shard, bad.jobId);
    });
    const t = through();
    expect((await consume(ms, t.env)).got).toEqual(["ack", "ack", "ack", "ack"]);
    expect(t.settles().map((c) => (c.args[1] as ActionJobOutcome[]).length)).toEqual([4, 1, 1, 1]);
    expect(await Promise.all(ms.map(async (m) => (await jobOf(shard, m.jobId)).state))).toEqual(["success", "claimed", "success", expect.stringMatching(/pending|dispatched/)]);
    expect(notTaken()).toEqual([]);
    expect(notReported()).toHaveLength(1);
    expect(notReported()[0]).toContain("could not report 1 action job(s)");
    expect(notReported()[0]).toContain(bad.jobId);
    expect(notReported()[0]).toContain("this row cannot be written");
    for (const m of ms) if (m !== bad) expect(notReported()[0]).not.toContain(m.jobId);
  });

  it("the one that could not be written is taken once it can be", async () => {
    const shard = "again:heals";
    const [a, b] = [await put(shard, "a"), await put(shard, "b")];
    during.set(shard, async () => {
      during.delete(shard);
      await unwritable(shard, a.jobId);
    });
    const t = through(async (c, go, nth) => {
      if (c.method === "settleActionJobs" && nth === 2) await inside(shard, (_i, s) => void s.storage.sql.exec("DROP TRIGGER broken"));
      return go();
    });
    await consume([a, b], t.env);
    expect(t.settles()).toHaveLength(2);
    for (const m of [a, b]) expect(await jobOf(shard, m.jobId)).toMatchObject({ state: "success", attempts: 1 });
    expect([...notReported(), ...notTaken()]).toEqual([]);
  });

  it("a consumer of the runtime before the batch RPCs hears that its one outcome was not taken", async () => {
    const shard = "again:one-rpc";
    const m = await put(shard, "x");
    await claim(m);
    await unwritable(shard, m.jobId);
    const told = await inside(shard, (i) => i.settleActionJob(shard, m.jobId, null).then(() => "nothing", (e: Error) => e.message));
    expect(told).toContain("this row cannot be written");
  });

  it.each([
    ["the shard does not say that it checks the claim", { checked: false }],
    ["the shard refuses it", { error: () => new EmberError("PartialWrite", "read-only") }],
    ["the invocation has no calls left", { error: () => new Error("Too many API requests by single Worker invocation.") }],
  ] as Array<[string, { checked?: false; error?: () => Error }]>)("one try only when %s", async (why, o) => {
    const shard = `again:no${why.length}`;
    const m = await put(shard, "x");
    const t = through(async (c, go) => {
      if (c.method === "settleActionJobs") throw (o.error ?? lost)();
      const r = (await go()) as ActionJobClaim[];
      return o.checked === false ? r.map(({ run, leaseMs, leaseUntil }) => ({ run, leaseMs, leaseUntil })) : r;
    });
    expect((await consume([m], t.env)).got).toEqual(["ack"]);
    expect(t.settles()).toHaveLength(1);
    expect(notReported()).toHaveLength(1);
  });

  it("no try starts 14 minutes into the batch, though the lease lasts", async () => {
    const shard = "again:late";
    const m = await put(shard, "x", { fn: "t:long" });
    const t = through((c, go) => {
      if (c.method === "settleActionJobs") throw lost();
      return go();
    });
    const now = Date.now.bind(Date);
    during.set(shard, async () => void vi.spyOn(Date, "now").mockImplementation(() => now() + 14 * 60_000));
    try {
      await consume([m], t.env);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
    expect(t.settles()).toHaveLength(1);
    expect(notReported()).toHaveLength(1);
  });

  it("the tries leave the batch's jobs half of the invocation's calls", async () => {
    const shard = "again:calls";
    const m = await put(shard, "x");
    const before = { ...readerLimits };
    try {
      readerLimits.rpcs = 6; // the claim, the report and one more try are half
      const t = through((c, go) => {
        if (c.method === "settleActionJobs") throw lost();
        return go();
      });
      await consume([m], t.env);
      expect(t.settles()).toHaveLength(2);
    } finally {
      Object.assign(readerLimits, before);
    }
  });
});

describe("a report is taken for its own claim only", () => {
  it("the lease ran out, the shard ran the job and another consumer claimed it: refused, and the answer says so", async () => {
    const shard = "claim:over";
    const m = await put(shard, "x", { fn: "t:short", fails: true });
    const first = await claim(m);
    expect(first).toMatchObject({ run: true, checked: true });
    // Its lease runs out: the shard runs it, it fails, and it goes out again.
    const again = await next(shard);
    // The second lease is a second long, too, and no turn of the shard ends it meanwhile.
    await byHand(shardStub(shard), async () => {
      const second = await claim(again);
      expect(second.leaseUntil).toBeGreaterThan(first.leaseUntil!);
      for (const o of [{ error: null }, { error: { code: "x", message: "late" } }, { released: true as const }]) {
        expect(await lease(shard).settleActionJobs(shard, [{ jobId: m.jobId, ...o, leaseUntil: first.leaseUntil! }])).toEqual({ stale: [m.jobId] });
        expect(await jobOf(shard, m.jobId)).toEqual({ state: "claimed", attempts: 1, run_at: second.leaseUntil });
      }
    });
  });

  it("one refused outcome does not hold back the others of its report", async () => {
    const shard = "claim:mixed";
    const [a, b] = [await put(shard, "a"), await put(shard, "b")];
    const [ca, cb] = [await claim(a), await claim(b)];
    expect(await lease(shard).settleActionJobs(shard, [{ jobId: a.jobId, error: null, leaseUntil: ca.leaseUntil! - 1 }, { jobId: b.jobId, error: null, leaseUntil: cb.leaseUntil! }])).toEqual({ stale: [a.jobId] });
    expect(await jobOf(shard, a.jobId)).toMatchObject({ state: "claimed" });
    expect(await jobOf(shard, b.jobId)).toMatchObject({ state: "success" });
  });

  it("a consumer of the runtime before it, which names no claim: as before", async () => {
    const shard = "claim:older";
    const [a, b] = [await put(shard, "a"), await put(shard, "b")];
    await claim(a);
    await claim(b);
    expect(await lease(shard).settleActionJobs(shard, [{ jobId: a.jobId, error: null }, { jobId: "gone", error: null }])).toEqual({ stale: [] });
    await (shardStub(shard) as unknown as { settleActionJob(s: string, id: string, e: null): Promise<void> }).settleActionJob(shard, b.jobId, null);
    for (const m of [a, b]) expect(await jobOf(shard, m.jobId)).toMatchObject({ state: "success" });
  });

  it("a restore to before the claim: refused, said once, and the lease brings the job back", async () => {
    const shard = "claim:restored";
    const m = await put(shard, "x");
    during.set(shard, () => inside(shard, (_i, s) => void s.storage.sql.exec("UPDATE _jobs SET state = 'dispatched', run_at = run_at - 1 WHERE job_id = ?", m.jobId)));
    expect((await consume([m])).got).toEqual(["ack"]);
    expect(notTaken()).toHaveLength(1);
    expect(await jobOf(shard, m.jobId)).toMatchObject({ state: "dispatched" });
  });
});

// The claim is the row's `run_at`: whatever else happens to the shard meanwhile must leave it, or a true report is refused.
describe("a true report is taken after", () => {
  const UNDO = "00000001-ffffffff-00005119-0123456789abcdef0123456789abcdef";
  const happenings: Record<string, (shard: string, id: string) => Promise<unknown>> = {
    "a cancel": async (shard, id) => expect(await shardStub(shard).cancelJob(shard, id)).toBe(false),
    "a restart": (shard) => evictDurableObject(shardStub(shard)),
    "a kill": kill,
    "alarm turns and maintenance": async (shard) => {
      for (let i = 0; i < 2; i++) await inside(shard, (_i, s) => s.storage.setAlarm(Date.now() + 60_000)).then(() => runDurableObjectAlarm(shardStub(shard)));
      await inside(shard, (i) => (i as unknown as { maintenance(): Promise<void> }).maintenance());
    },
    "another job that kills its turns until it fails for good (#505)": async (shard) => {
      const { id } = (await inside(shard, (i, s) => (objects.push(s), i.enqueueJob(shard, { fn: "t:die", args: { s: shard }, kind: "mutation" })))) as { id: string };
      const job = await until(async () => {
        await inside(shard, (_i, s) => void objects.push(s)).catch(() => undefined);
        return jobOf(shard, id).catch(() => undefined);
      }, (j) => j?.state === "failed");
      expect(job).toMatchObject({ state: "failed" });
    },
    "a commit and a new job": async (shard) => {
      await shardStub(shard).mutation(shard, "t:put", { n: 1 } as never, null);
      await shardStub(shard).enqueueJob(shard, { fn: "t:put", args: { n: 2 }, runAt: Date.now() + 60_000 });
    },
    "an import": (shard) =>
      inside(shard, async (i) => {
        expect(await i.importBegin(shard, { tables: ["docs"] })).toMatchObject({ ok: true });
        expect(await i.importFinish(shard)).toMatchObject({ ok: true });
      }),
    "a restore to after the claim": async (shard) => {
      // Local workerd has no PITR: what a real one leaves is a new instance without the marker (restore.test.ts).
      const p = await inside(shard, (i, s) => {
        (s.storage as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => UNDO;
        return i.restorePrepare(shard, UNDO, "test");
      });
      await inside(shard, (_i, s) => void s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'"));
      await evictDurableObject(shardStub(shard));
      await inside(shard, (i) => i.restoreFinish(shard, { ...p, bookmark: UNDO, label: "test" } as never));
    },
    "an upgrade that rebuilds `_jobs`": async (shard) => {
      await inside(shard, (_i, s) => {
        const { sql } = s.storage;
        const cols = "id, run_at, fn, args, kind, state, attempts, max_attempts, last_error, dedup_key, created_at, updated_at, job_id";
        sql.exec("ALTER TABLE _jobs RENAME TO newer");
        sql.exec(`CREATE TABLE _jobs (id INTEGER PRIMARY KEY, run_at INTEGER NOT NULL, fn TEXT NOT NULL, args TEXT NOT NULL, kind TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL, last_error TEXT, dedup_key TEXT UNIQUE,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, job_id TEXT) STRICT`);
        sql.exec(`INSERT INTO _jobs(${cols}) SELECT ${cols} FROM newer`);
        sql.exec("DROP TABLE newer");
        sql.exec("INSERT INTO _ember_rt_meta(k, v) VALUES ('rt_schema', '2') ON CONFLICT(k) DO UPDATE SET v = excluded.v");
      });
      await shardStub(shard).restoreAbort().catch(() => undefined);
      expect(await inside(shard, (_i, s) => String(s.storage.sql.exec("SELECT sql FROM sqlite_master WHERE name = '_jobs'").one().sql))).not.toMatch(/UNIQUE/);
    },
  };
  it.each(Object.keys(happenings))("%s", async (what) => {
    const shard = `held:${Object.keys(happenings).indexOf(what)}`;
    const m = await put(shard, "x");
    const c = await claim(m);
    await happenings[what]!(shard, m.jobId);
    expect(await jobOf(shard, m.jobId)).toEqual({ state: "claimed", attempts: 0, run_at: c.leaseUntil });
    expect(await lease(shard).settleActionJobs(shard, [{ jobId: m.jobId, error: null, leaseUntil: c.leaseUntil! }])).toEqual({ stale: [] });
    expect(await jobOf(shard, m.jobId)).toMatchObject({ state: "success" });
  });
});
