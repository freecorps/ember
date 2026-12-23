// A group of mutations closes once those that ran have used 8 MiB together (docs/design/partial-writes.md §6, #493): the rest
// run in the next group, in order, and none fails because of it. That each group is kept when a later one is killed:
// turn-guard.test.ts. The groups of a backlog run over several turns, and an identity can be revoked between two of them.
import { env, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineApp, defineSchema, defineTable, mutation, unsafeRef, v, type Identity, type MutationCtx } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker, type MutationOutcome, type Shard } from "../src/index.ts";
import { connect, hello, is, shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const MiB = 1024 * 1024;
type Db = { insert(t: string, d: Record<string, unknown>): string; query(t: string): { first(): unknown } };
const db = (ctx: unknown) => (ctx as { db: Db }).db;
const functions = {
  g: {
    /** Writes `mib` MiB. */
    write: mutation({
      args: { n: v.number(), mib: v.number(), fail: v.optional(v.boolean()) },
      handler: (ctx, a) => {
        db(ctx).insert("docs", { n: a.n, body: "x".repeat(a.mib * MiB) });
        if (a.fail) throw new Error("rolled back");
        return a.n;
      },
    }),
    /** Reads the first document `times` times. */
    read: mutation({
      args: { n: v.number(), times: v.number() },
      handler: (ctx, a) => {
        for (let i = 0; i < a.times; i++) db(ctx).query("docs").first();
        db(ctx).insert("seen", { n: a.n });
      },
    }),
    note: mutation({ args: { n: v.number(), blob: v.string() }, handler: (ctx, a) => void db(ctx).insert("seen", { n: a.n }) }),
    /** Schedules a job with an argument of 1 MiB. */
    later: mutation({ args: { n: v.number() }, handler: (ctx, a) => void (ctx as MutationCtx).scheduler.runAfter(3_600_000, unsafeRef<"mutation">("g:note"), { n: a.n, blob: "x".repeat(MiB) }) }),
    secret: mutation({ sensitive: true, args: { n: v.number() }, handler: (ctx, a) => void db(ctx).insert("seen", { n: a.n }) }),
  },
};
beforeAll(() => {
  const { crons: _c, triggers: _t, ...base } = config;
  createEmberWorker({ ...base, app: defineApp({}), schema: defineSchema({ tables: { docs: defineTable({ n: v.number(), body: v.string() }), seen: defineTable({ n: v.number() }) } }), functions });
});
afterAll(() => setEmberConfig(config));

type Call = { fn: string; args: Record<string, unknown>; dedupKey?: string };
let shards = 0;
/** The calls, all waiting for the same group commit, on a new shard: their outcomes, and what each commit wrote. */
async function together(calls: Call[], first?: (i: Shard, shard: string) => unknown) {
  const shard = `big:${++shards}`;
  await shardStub(shard).warm(shard);
  return runInDurableObject(shardStub(shard), async (i: Shard, s) => {
    await first?.(i, shard);
    const all = (q: string) => s.storage.sql.exec(q).toArray();
    const from = Number(all("SELECT coalesce(max(version), 0) AS v FROM _ember_changes")[0]!.v);
    const done: number[] = [];
    const out: MutationOutcome[] = await Promise.all(calls.map((c, k) => i.mutation(shard, c.fn, c.args, null, true, c.dedupKey ? { dedupKey: c.dedupKey } : {}).finally(() => done.push(k))));
    const { stats, version } = await i.inspect();
    return { out, done, sizes: stats.batchSizes.slice(first ? 1 : 0), commits: version - from, docs: all("SELECT n FROM docs ORDER BY _rowid").map((r) => r.n), seen: all("SELECT n FROM seen ORDER BY _rowid").map((r) => r.n) };
  });
}
const writes = (n: number, mib = 1): Call[] => Array.from({ length: n }, (_, k) => ({ fn: "g:write", args: { n: k, mib } }));
const upTo = (n: number) => Array.from({ length: n }, (_, k) => k);
const one = (i: Shard, shard: string) => i.mutation(shard, "g:write", { n: -1, mib: 1 }, null, true);

describe("a group of mutations", () => {
  it("closes at 8 MiB written, and the rest run in the next ones, in order", async () => {
    const r = await together(writes(20));
    expect(r.out.map((o) => (o.ok ? o.value : o.error))).toEqual(upTo(20));
    expect(r).toMatchObject({ sizes: [8, 8, 4], commits: 3, docs: upTo(20), done: upTo(20) });
    expect(r.out.map((o) => (o as { version: number }).version)).toEqual([...Array(8).fill(1), ...Array(8).fill(2), ...Array(4).fill(3)]);
  });

  it("counts what they read too", async () => {
    const r = await together(upTo(6).map((n) => ({ fn: "g:read", args: { n, times: 4 } })), one);
    expect(r).toMatchObject({ sizes: [2, 2, 2], commits: 3, seen: upTo(6) });
  });

  it("counts the arguments of the jobs they schedule", async () => {
    expect(await together(upTo(20).map((n) => ({ fn: "g:later", args: { n } })))).toMatchObject({ sizes: [8, 8, 4] });
  });

  it("small ones still share one", async () => {
    expect(await together(upTo(60).map((n) => ({ fn: "g:read", args: { n, times: 0 } })))).toMatchObject({ sizes: [60], commits: 1 });
  });

  it("one that fails is undone alone, and fails nothing it did not run with", async () => {
    const calls = writes(12);
    calls[2]!.args.fail = true;
    const r = await together(calls);
    expect(r.out.map((o) => o.ok)).toEqual(upTo(12).map((n) => n !== 2));
    expect(r).toMatchObject({ sizes: [8, 4], docs: upTo(12).filter((n) => n !== 2) });
  });

  it("the same mutation sent twice runs once, in whichever group", async () => {
    const calls = writes(10).map((c, k) => ({ ...c, dedupKey: `k${k}` }));
    const r = await together([calls[9]!, ...calls.slice(0, 9), calls[8]!, calls[9]!, calls[0]!]);
    expect(r.out.map((o) => (o as { value: unknown }).value)).toEqual([9, ...upTo(9), 8, 9, 0]);
    expect(r.docs).toEqual([9, ...upTo(9)]);
    expect(r.sizes).toEqual([8, 2]);
  });

  it("a commit that fails is told only to the mutations in it", async () => {
    const r = await together(writes(10), (i) => {
      const inst = i as unknown as { recordCommit(...a: unknown[]): number };
      const real = inst.recordCommit;
      inst.recordCommit = () => {
        inst.recordCommit = real;
        throw new Error("the disk is gone");
      };
    });
    expect(r.out.map((o) => o.ok)).toEqual([...Array(8).fill(false), true, true]);
    expect(r.docs).toEqual([8, 9]);
  });
});

describe("a group of scheduled mutations", () => {
  const due = async (shard: string, jobs: Call[]) => {
    await shardStub(shard).warm(shard);
    return runInDurableObject(shardStub(shard), async (i: Shard, s) => {
      await one(i, shard);
      for (const j of jobs) await i.enqueueJob(shard, { fn: j.fn, args: j.args, runAt: Date.now() + 3_600_000 });
      s.storage.sql.exec("UPDATE _jobs SET run_at = 1");
      const from = (await i.inspect()).version;
      const driver = (i as unknown as { driver: { exec(q: string, ...p: unknown[]): { rows: Array<Record<string, unknown>> } } }).driver;
      const real = driver.exec;
      let loaded = 0;
      driver.exec = function (q, ...p) {
        const r = real.call(this, q, ...p);
        if (q.includes("_jobs")) for (const row of r.rows) loaded += typeof row.args === "string" ? row.args.length : 0;
        return r;
      };
      await i.alarm();
      driver.exec = real;
      const all = (q: string) => s.storage.sql.exec(q).toArray();
      return { loaded, commits: (await i.inspect()).version - from, seen: all("SELECT n FROM seen ORDER BY _rowid").map((x) => x.n), jobs: all("SELECT state, attempts, count(*) AS n FROM _jobs GROUP BY 1, 2") };
    });
  };

  it("closes at 8 MiB too: the rest stay due and run in the same alarm", async () => {
    const r = await due("big:jobs", upTo(50).map((n) => ({ fn: "g:read", args: { n, times: 4 } })));
    expect(r).toMatchObject({ commits: 25, seen: upTo(50), jobs: [{ state: "success", attempts: 1, n: 50 }] });
  });

  it("loads no more arguments than one group takes, and the head of the next", async () => {
    const r = await due("big:args", upTo(50).map((n) => ({ fn: "g:note", args: { n, blob: "x".repeat(MiB) } })));
    expect(r).toMatchObject({ commits: 7, seen: upTo(50), jobs: [{ state: "success", attempts: 1, n: 50 }] });
    // Each job once with its group; the head alone before each group, and again after the turn between two.
    expect(r.loaded / MiB).toBeLessThan(50 + 2 * 7);
  });
});

describe("an identity revoked while its calls wait", () => {
  const REFUSED = { ok: false, error: { code: "unauthenticated", message: "access revoked: sign in again", revoked: true } };
  const who = (subject: string, sid = "s1", iat?: number): Identity => ({ subject, claims: { sid }, ...(iat === undefined ? {} : { iat }) });
  const old = Math.floor(Date.now() / 1000) - 60;
  type Inner = { cfg: Record<string, any>; pending: unknown[]; zsending: Map<unknown, Promise<void>>; drain(): void; pullGate(): Promise<void> | null };
  const inner = (i: Shard) => i as unknown as Inner;
  /** On a new shard, with its own config. */
  const on = async <T>(cfg: Record<string, unknown>, fn: (i: Shard, shard: string, docs: () => unknown[]) => Promise<T>) => {
    const shard = `big:${++shards}`;
    await shardStub(shard).warm(shard);
    return runInDurableObject(shardStub(shard), (i: Shard, s) => {
      inner(i).cfg = { ...inner(i).cfg, ...cfg };
      return fn(i, shard, () => s.storage.sql.exec("SELECT n FROM docs ORDER BY _rowid").toArray().map((r) => r.n));
    });
  };

  it.each([
    ["by the bytes they write", {}, who("u1", "s1", old), { subject: "u1" }, {}, 8],
    ["by their number", { groupCommit: { maxBatch: 3 } }, who("u1", "s1", old), { subject: "u1" }, {}, 3],
    ["and the revocation is not remembered", {}, who("u1", "s1", old), { subject: "u1" }, { forMs: 0 }, 8],
    ["and the token does not say when it was issued", {}, who("u1"), { subject: "u1" }, {}, 8],
    ["and one session is revoked", {}, who("u1"), { claim: "sid", value: "s1" }, {}, 8],
  ] as const)("nothing of it commits afterwards, when groups close %s", (_, cfg, identity, match, opts, first) =>
    on(cfg, async (i, shard, docs) => {
      const calls = writes(24).map((c) => i.mutation(shard, c.fn, c.args, identity));
      await calls[0];
      await i.revokeSockets(shard, match, opts);
      expect(docs()).toEqual(upTo(first));
      expect((await Promise.all(calls)).map((o) => (o.ok ? o.value : o))).toEqual([...upTo(first), ...Array(24 - first).fill(REFUSED)]);
      await sleep(20);
      expect(docs()).toEqual(upTo(first));
      // A new sign-in runs.
      expect(await i.mutation(shard, "g:write", { n: 99, mib: 0 }, who("u1", "s2", old + 3_600))).toMatchObject({ ok: true });
    }),
  );

  it("the calls of others in the same queue commit, in order", () =>
    on({}, async (i, shard, docs) => {
      const calls = writes(24).map((c, k) => i.mutation(shard, c.fn, c.args, k % 3 ? who("u1") : k % 2 ? who("u2") : null));
      await calls[0];
      await i.revokeSockets(shard, { subject: "u1" });
      const out = await Promise.all(calls);
      const kept = upTo(24).filter((k) => k < 8 || k % 3 === 0);
      expect(out.map((o, k) => (o.ok ? k : -1)).filter((k) => k >= 0)).toEqual(kept);
      expect(docs()).toEqual(kept);
    }));

  it("the same mutation sent by a session that stays runs, once", () =>
    on({}, async (i, shard, docs) => {
      const send = (n: number, sid: string) => i.mutation(shard, "g:write", { n, mib: 1 }, who("u1", sid), false, { dedupKey: `k${n}` });
      const calls = [...upTo(8).map((n) => send(n, "s2")), send(8, "s1"), send(8, "s2"), send(8, "s1"), send(8, "s2")];
      await calls[0];
      await i.revokeSockets(shard, { claim: "sid", value: "s1" });
      expect((await Promise.all(calls)).slice(8)).toMatchObject([REFUSED, { ok: true, value: 8 }, REFUSED, { ok: true, value: 8 }]);
      expect(docs()).toEqual(upTo(9));
    }));

  it.each([
    ["told", false, false],
    ["closed", true, false],
    ["closed with a frame still being compressed", true, true],
  ])("over a socket, each is answered before the socket is %s", (_, close, compressing) =>
    on({ groupCommit: { windowMs: 60_000 } }, async (i, shard, docs) => {
      const c = await connect(shard);
      const other = await connect(shard);
      let closed = 0;
      c.ws.addEventListener("close", (e) => void (closed = e.code));
      await hello(c, "c", `sess:u1:s1:${old}`, ["batch", "zframe"]);
      await hello(other, "o", `sess:u2:s1:${old}`, ["batch"]);
      for (const n of upTo(4)) (n % 2 ? other : c).send({ t: "mut", mid: n, fn: "g:write", args: { n, mib: 0 } });
      while (inner(i).pending.length < 4) await sleep(1);
      if (compressing) for (const ws of (i as unknown as { sockets: Map<string, unknown> }).sockets.values()) inner(i).zsending.set(ws, Promise.resolve());
      expect(await i.revokeSockets(shard, { subject: "u1" }, { close })).toEqual({ sockets: 1 });
      while (close ? !closed : !c.frames.some((f) => f.t === "authExpired")) await sleep(1);
      expect(c.frames.filter((f) => f.t === "mres" || f.t === "authExpired")).toMatchObject([{ t: "mres", mid: 0, ...REFUSED }, { t: "mres", mid: 2, ...REFUSED }, ...(close ? [] : [{ t: "authExpired", revoked: true }])]);
      expect(closed).toBe(close ? 4401 : 0);
      inner(i).drain();
      for (const mid of [1, 3]) await other.waitFor(is("mres", (m) => m.mid === mid && m.ok));
      expect(docs()).toEqual([1, 3]);
      other.close();
      if (!close) c.close();
    }),
  );

  it("one that had run before, and was sent again, gets its own outcome", () =>
    on({}, async (i, shard, docs) => {
      const rpc = (n: number) => i.mutation(shard, "g:write", { n, mib: 0 }, who("u1"), false, { dedupKey: `k${n}` });
      const first = [await rpc(0), await rpc(1)];
      const token = `sess:u1:s1:${old}`;
      const frame = (n: number) => ({ t: "mut", mid: n, fn: "g:write", args: { n, mib: 0 } }) as const;
      const lost = await connect(shard);
      await hello(lost, "c", token, ["ack"]);
      for (const n of [2, 3]) lost.send(frame(n));
      for (const n of [2, 3]) await lost.waitFor(is("mres", (m) => m.mid === n && m.ok));
      lost.close();
      const ran = docs();
      expect(ran).toEqual(upTo(4));

      // The client never saw those answers: it sends them again, and one more.
      inner(i).cfg = { ...inner(i).cfg, groupCommit: { windowMs: 60_000 } };
      const c = await connect(shard);
      await hello(c, "c", token, ["ack"]);
      for (const n of [2, 3, 4]) c.send(frame(n));
      const calls = [rpc(0), rpc(1), rpc(5)];
      while (inner(i).pending.length < 6) await sleep(1);
      await i.revokeSockets(shard, { subject: "u1" });
      expect(await Promise.all(calls)).toMatchObject([...first, REFUSED]);
      await c.waitFor(is("authExpired"));
      expect(c.frames.filter((f) => f.t === "mres")).toMatchObject([{ mid: 2, ok: true, value: 2 }, { mid: 3, ok: true, value: 3 }, { mid: 4, ...REFUSED }]);
      inner(i).drain();
      expect(docs()).toEqual(ran);
      c.close();
    }));

  it.each(["behind the check of a session", "for a pull of the replicated tables"] as const)("a frame that waits %s on a socket closed by the revocation runs nothing, and is not answered", (why) =>
    on({}, async (i, shard, docs) => {
      const c = await connect(shard);
      let closed = 0;
      c.ws.addEventListener("close", (e) => void (closed = e.code));
      await hello(c, "c", `sess:u1:s1:${old}`);
      let waiting = 0;
      let go!: () => void;
      const gate = new Promise<void>((r) => (go = r));
      if (why === "behind the check of a session") {
        inner(i).cfg = { ...inner(i).cfg, auth: { verify: async () => (waiting++, await gate, who("u1")) } };
        c.send({ t: "mut", mid: 1, fn: "g:secret", args: { n: 1 } });
      } else inner(i).pullGate = () => (waiting++, gate);
      c.send({ t: "mut", mid: 2, fn: "g:write", args: { n: 2, mib: 0 } });
      while (!waiting) await sleep(1);
      await sleep(20); // the second frame arrives
      await i.revokeSockets(shard, { subject: "u1" }, { close: true, forMs: 0 });
      go();
      while (!closed) await sleep(1);
      await sleep(20);
      expect([docs(), inner(i).pending.length, closed]).toEqual([[], 0, 4401]);
      expect(c.frames.filter((f) => f.t === "mres")).toEqual([]);
    }),
  );

  it("one whose call had arrived, and waited for something before it was queued", () =>
    on({}, async (i, shard, docs) => {
      // For a pull of the replicated tables.
      let go!: () => void;
      const gate = new Promise<void>((r) => (go = r));
      inner(i).pullGate = () => gate;
      const calls = [who("u1"), who("u2")].map((id, n) => i.mutation(shard, "g:write", { n, mib: 0 }, id));
      await i.revokeSockets(shard, { subject: "u1" }, { forMs: 0 });
      go();
      expect(await Promise.all(calls)).toMatchObject([REFUSED, { ok: true }]);
      expect(docs()).toEqual([1]);
      inner(i).pullGate = () => null;

      // For the check of its session, whose answer was given before.
      const c = await connect(shard);
      await hello(c, "c", `sess:u1:s1:${old}`);
      let checking = 0;
      let answer!: (id: Identity) => void;
      inner(i).cfg = { ...inner(i).cfg, auth: { verify: () => (checking++, new Promise<Identity>((r) => (answer = r))) } };
      c.send({ t: "mut", mid: 1, fn: "g:secret", args: { n: 1 } });
      while (!checking) await sleep(1);
      await i.revokeSockets(shard, { subject: "u1" }, { forMs: 0 });
      answer(who("u1"));
      expect(await c.waitFor(is("mres"))).toMatchObject({ mid: 1, ...REFUSED });
      c.close();
    }));
});
