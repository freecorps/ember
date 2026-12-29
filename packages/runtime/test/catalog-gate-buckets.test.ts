// The bucketed catalog's registration gate, slice 4a1 (#218, docs/design/catalog.md §5, §13): under the test flag
// (the `catalog` project), with a layout. The gate table (every named shard but global:main, opening on the bucket's
// ack), the in-shard attempts, the persisted failure state (X-M1) with the period's attempt recorded before it is sent
// (D-23), held socket mutations and the attachment's `hold` (AA3), the alarm at ≤ `dir_reg_until` and the boot scan
// (AA2, BB3), the 1013 close of every holding socket, the cut marker (BB1), one failure-state rule for every trigger
// (BB2), 503 + Retry-After on the HTTP mutation path (BB4), `Unavailable` to RPC callers (X-M3), the idle retry, the
// persisted layout and the forward (§4.2). A bucket that cannot be reached is `dirTest.failRegister`; time is moved by
// writing `dir_reg_until`/`dir_reg_due` and running the alarm (no real wait for a period).
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bucketOf, DIR_PROTOCOL, type DirLayoutRecord } from "@freecorps/ember-server";
import { dirTest } from "../src/directory.ts";
import type { Shard } from "../src/shard.ts";
import { runAlarm } from "./alarms.ts";
import { api, connect, hello, is, type Client } from "./helpers.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-gate" };
const SECRET = `buckets:${N}:${REC.incarnation}`;

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const root = () => byName("_dir:root");
const gm = () => byName("global:main");
const fresh = (kind = "gate") => `${kind}:${crypto.randomUUID().slice(0, 12)}`;

/** The private parts of a Shard these tests drive. */
type Inner = {
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  deleteMeta(k: string): void;
  setShardName(name: string): void;
  registerInCatalog(resync: boolean): Promise<void>;
  checkSensitive(fn: string, att: unknown): Promise<unknown>;
  holders: Map<WebSocket, "held" | "lost">;
  pending: unknown[];
  cut: WeakSet<WebSocket>;
  regGate: { inFlight: boolean; run(): Promise<{ ok: true } | { ok: false; kind: "entered" | "inside" | "failed"; until: number }> };
  registerOnce(name: string): Promise<void>;
  registrationDue(): boolean;
  enqueue(p: unknown): void;
  armAlarm(): void;
  dropHeld(ws: WebSocket, sid: string): void;
  handleOne(ws: WebSocket, msg: { t: string; mid?: unknown }): Promise<void>;
  registering: Promise<void> | null;
  announcing: Promise<void> | null;
};
const inner = (i: Shard) => i as unknown as Inner;
const meta = (name: string, k: string) => runInDurableObject(byName(name), (i: Shard) => inner(i).getMeta(k));
const rows = (name: string, sql: string, ...p: SqlStorageValue[]) => runInDurableObject(byName(name), (_i: Shard, s) => s.storage.sql.exec(sql, ...p).toArray());
const bodies = async (name: string) => (await rows(name, "SELECT body FROM messages ORDER BY rowid")).map((r) => r.body);
/**
 * Waits until no registration is in flight on `name`, whatever the runs' outcomes (a test that cares asserts its run's
 * outcome itself): each pass awaits the run in flight, its rejection included, then looks again, since another trigger
 * (a gated mutation, a retry) may have started the next run meanwhile. No timer: every pass awaits a real run.
 */
async function settled(name: string): Promise<void> {
  await runInDurableObject(byName(name), async (i: Shard) => {
    const gate = inner(i).regGate;
    while (gate.inFlight) await gate.run().catch(() => {});
  });
}
/**
 * Runs `fn` inside `name`'s Durable Object and waits there for what it returns. A promise continues in the context that
 * settled it (workerd), so the deferreds below are settled and awaited only in here: the shard's own work never runs in
 * the test's context, and the test's socket I/O never runs in the shard's.
 */
const step = <T>(name: string, fn: (i: Shard) => Promise<T> | T): Promise<T> => runInDurableObject(byName(name), (i: Shard) => fn(i));
/** A promise the test settles at the step it chooses (inside `step`). */
type Deferred<T = void> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((ok, ko) => {
    resolve = ok;
    reject = ko;
  });
  return { promise, resolve, reject };
}
/**
 * Each registration attempt's deadline, fired by the test (`dirTest.attemptDeadline`) in place of a timer: `fire(k)`
 * fails attempt k as its deadline would; an attempt whose deadline is never fired waits for its own answer.
 */
function deadlines(): { fire(k: number): void } {
  const all: Array<Deferred<never>> = [];
  dirTest.attemptDeadline = () => {
    const d = deferred<never>();
    all.push(d);
    return d.promise;
  };
  return {
    fire: (k) => {
      const d = all[k - 1];
      // A step fired out of order fails loudly here, not as a TypeError.
      if (!d) throw new Error(`test: attempt ${k}'s deadline is not armed yet (attempt ${k} was not sent)`);
      d.reject(new Error(`test: attempt ${k}'s deadline`));
    },
  };
}
/**
 * The mutations that reached `name`'s `enqueue` (where the gate holds them), counted on the current instance (an
 * eviction drops the count): `arrived(n)` resolves once `n` did.
 */
async function arrivals(name: string): Promise<(n: number) => Promise<void>> {
  let count = 0;
  const waiting: Array<{ n: number; d: Deferred }> = [];
  await step(name, (i) => {
    const s = inner(i);
    const enqueue = s.enqueue.bind(s);
    s.enqueue = (p: unknown) => {
      enqueue(p);
      count++;
      for (const w of waiting.filter((w) => count >= w.n)) {
        waiting.splice(waiting.indexOf(w), 1);
        w.d.resolve();
      }
    };
  });
  return (n) =>
    step(name, () => {
      if (count >= n) return;
      const d = deferred();
      waiting.push({ n, d });
      return d.promise;
    });
}
/** The first socket close `name`'s current instance handled (`webSocketClose`'s `dropHeld`): `dropped()` resolves after it. */
async function drops(name: string): Promise<() => Promise<void>> {
  const dropped = deferred();
  await step(name, (i) => {
    const s = inner(i);
    const dropHeld = s.dropHeld.bind(s);
    s.dropHeld = (ws: WebSocket, sid: string) => {
      dropHeld(ws, sid);
      dropped.resolve();
    };
  });
  return () => step(name, () => dropped.promise);
}
let barrierQid = 1_000_000;
/**
 * Waits until the shard handled every frame `c` sent before: it handles one socket's frames in order (`chains`), so a
 * query sent after them is answered after them. For frames that never reach `enqueue` (a cut socket's), or that wake an
 * evicted shard (a `runInDurableObject` could wake it first).
 */
async function handled(c: Client): Promise<void> {
  const qid = ++barrierQid;
  c.send({ t: "q", qid, fn: "messages:list", args: { channel: "barrier" } });
  await c.waitFor(is("qres", (m) => m.qid === qid));
}
/**
 * A late ack driven step by step, with no wall-clock deadline (`dirTest.attemptDeadline`): `name`'s registration attempt
 * 1 is out until the test fires its deadline (`fire(1)`, it then counts as failed) and `release`s it, then registers
 * for real (`acked` once its ack is persisted); every later attempt runs `then(k)` and throws (the bucket cannot be
 * reached), and has no deadline. Installed before the shard knows its name: the boot's registration run sends attempt
 * 1 (`sent`). `queued` resolves once a mutation waits in `pending`. Used inside `step` only.
 */
async function lateAck(name: string, then?: (k: number, t: { release: () => void; acked: Promise<void> }) => Promise<void> | void) {
  const deadline = deadlines();
  const sent = deferred();
  const release = deferred();
  const acked = deferred();
  const queued = deferred();
  await runInDurableObject(byName(name), (i: Shard) => {
    const s = inner(i);
    const real = s.registerOnce.bind(s);
    const enqueue = s.enqueue.bind(s);
    let calls = 0;
    s.registerOnce = async (n: string) => {
      const k = ++calls;
      if (k === 1) {
        sent.resolve();
        await release.promise;
        await real(n);
        acked.resolve();
        return;
      }
      await then?.(k, { release: () => release.resolve(), acked: acked.promise });
      throw new Error("test: the bucket cannot be reached");
    };
    s.enqueue = (p: unknown) => {
      enqueue(p);
      queued.resolve();
    };
  });
  return {
    sent: sent.promise,
    queued: queued.promise,
    acked: acked.promise,
    release: () => release.resolve(),
    fire: deadline.fire,
  };
}
/** How much later than the shard says a period of `heldPeriods` ends: past any test, and before the idle retry (an hour). */
const HELD_MS = 600_000;
/**
 * From here on a failed period of `name` ends when the test says (`endPeriod`), and not a second after it began, which a
 * slow machine spends between two steps: in the turn that records a period, before its alarm can run, its end is moved on.
 * Answers what the shard had written then, and the alarm that it had set for it: that one is seen here only, since the end
 * that was moved needs another, which this sets. Called before the shard knows its name, so that the boot's run is held too;
 * an eviction takes it away, and the period in the meta stays.
 */
async function heldPeriods(name: string): Promise<() => Promise<Period>> {
  const recorded: Array<Promise<Period>> = [];
  let last: number | undefined;
  periods.push(recorded);
  await runInDurableObject(byName(name), (i: Shard, { storage }) => {
    const s = inner(i);
    const run = s.regGate.run.bind(s.regGate);
    s.regGate.run = async () => {
      const o = await run();
      // Every trigger shares the run: the first one to go on moves it.
      if (!o.ok && o.kind !== "inside" && last !== o.until) {
        last = o.until;
        const wrote = { backoff: s.getMeta("dir_reg_backoff"), until: Number(s.getMeta("dir_reg_until")), due: Number(s.getMeta("dir_reg_due")), holding: s.holders.size > 0 };
        // Asked before the line that sets another, so it is the shard's own.
        recorded.push(storage.getAlarm().then((alarm) => ({ ...wrote, alarm })));
        s.setMeta("dir_reg_until", String(o.until + HELD_MS));
        s.armAlarm();
      }
      return o;
    };
  });
  return () => {
    if (!recorded.length) throw new Error(`test: ${name} recorded no failed period`);
    return recorded.at(-1)!;
  };
}
/** What a shard had written of a failed period, whether it held a mutation of a socket, and its alarm. */
type Period = { backoff: string | null; until: number; due: number; holding: boolean; alarm: number | null };
/** Those of the test that runs. */
const periods: Array<Array<Promise<Period>>> = [];
/** The period is over (time moved, not waited): its end in the past. */
const endPeriod = (name: string) => runInDurableObject(byName(name), (i: Shard) => inner(i).setMeta("dir_reg_until", String(Date.now() - 1)));
const send = (c: Client, mid: number, body: string, channel = "g") => c.send({ t: "mut", mid, fn: "messages:send", args: { channel, body } });
function closed(c: Client): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => c.ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason }), { once: true }));
}
/** A connected socket of `name` after `hello`. */
async function socket(name: string): Promise<Client> {
  const c = await connect(name);
  await hello(c);
  return c;
}

beforeAll(async () => {
  expect(await root().adopt({ record: REC })).toMatchObject({ ok: true, record: REC });
});
beforeEach(() => {
  dirTest.layout = SECRET;
});
afterEach(async () => {
  // The shard set an alarm of its own for each: at the period's end when it holds a mutation, else for the idle retry.
  for (const p of await Promise.all(periods.splice(0).flat())) expect(p.alarm ?? Infinity, JSON.stringify(p)).toBeLessThanOrEqual(p.holding ? p.until : p.due);
  delete dirTest.layout;
  delete dirTest.failRegister;
  delete dirTest.registerAttempts;
  delete dirTest.failRestoreRecord;
  delete dirTest.attemptMs;
  delete dirTest.attemptDeadline;
  delete dirTest.registerShardCalls;
});

describe("the gate table (catalog §5)", () => {
  it("every named shard is gated (no .e2ee() table here); the bucket's ack opens it and persists the layout", async () => {
    const name = fresh();
    const r = await api("mutation", { fn: "messages:send", args: { channel: "c", body: "first" }, shard: name });
    expect(r.status).toBe(200);
    expect(await meta(name, "dir_registered")).not.toBeNull();
    expect(JSON.parse((await meta(name, "dir_layout"))!)).toEqual(REC);
    expect(await meta(name, "catalog_registered")).toBeNull(); // the bucket alone: no dual write (slice 4a1)
    const b = bucketOf(name, N);
    expect(await byName(`_dir:${b}`).dirGet({ b, shard: name })).toMatchObject({ ok: true, row: { shard: name, origin: "shard" } });
    // The persisted layout outlives the secret (§9.5): the shard stays in `buckets` mode, registered.
    delete dirTest.layout;
    dirTest.failRegister = 100;
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "second" }, shard: name })).status).toBe(200);
    expect(dirTest.registerAttempts ?? 0).toBe(0);
  });

  it("a shard holding catalog_registered (registered before the flip) is not gated", async () => {
    const name = fresh();
    await runInDurableObject(byName(name), (i: Shard) => {
      inner(i).setMeta("catalog_registered", String(Date.now()));
      inner(i).setMeta("dir_reg_at", String(Date.now()));
    });
    dirTest.failRegister = 100;
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: name })).status).toBe(200);
    expect(dirTest.registerAttempts ?? 0).toBe(0);
  });

  it("global:main is never gated", async () => {
    dirTest.failRegister = 100;
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "gm" }, shard: "global:main" })).status).toBe(200);
  });
});

describe("the in-shard attempts and the persisted failure state (X-M1, D-23)", () => {
  it("two failed attempts then a success: committed, no failure state", async () => {
    const name = fresh();
    dirTest.failRegister = 2;
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: name })).status).toBe(200);
    expect(dirTest.registerAttempts).toBe(3);
    expect(await meta(name, "dir_reg_backoff")).toBeNull();
  });

  it("three failures: the state is persisted, the HTTP caller gets 503 + Retry-After (no `gate` field), and inside the period no attempt is made", async () => {
    const name = fresh();
    const period = await heldPeriods(name);
    dirTest.failRegister = 3;
    const before = Date.now();
    const res = await SELF.fetch("http://ember/api/mutation", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "messages:send", args: { channel: "c", body: "x" }, shard: name }) });
    expect(res.status).toBe(503);
    const retryAfter = Number(res.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(2); // 1 s × (1 + random/2), whole seconds rounded up
    const body = (await res.json()) as { ok: boolean; error: { code: string; data: { reason: string; retryAfterMs: number } } };
    expect(body).toMatchObject({ ok: false, error: { code: "Unavailable", data: { reason: "registration" } } });
    expect(Object.keys(body)).toEqual(["ok", "error"]);
    expect(body.error.data.retryAfterMs).toBeLessThanOrEqual(1500);
    expect(dirTest.registerAttempts).toBe(3);
    const { backoff, until, due } = await period();
    expect(backoff).toBe("1000");
    expect(until).toBeGreaterThanOrEqual(before + 1000);
    expect(until).toBeLessThanOrEqual(Date.now() + 1500);
    expect(due).toBeGreaterThanOrEqual(before + 3_600_000);
    // The per-function path answers the same way; inside the period, no attempt.
    const perFn = await SELF.fetch(`http://ember/api/mutation/messages:send?shard=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel: "c", body: "y" }) });
    expect(perFn.status).toBe(503);
    expect(perFn.headers.get("retry-after")).not.toBeNull();
    expect(dirTest.registerAttempts).toBe(3);
    // An RPC caller (an action's ctx.runMutation, X-M3) gets `Unavailable` and never the internal `gate` field.
    const rpc = await byName(name).mutation(name, "messages:send", { channel: "c", body: "z" }, null, false, {});
    expect(rpc).toEqual({ ok: false, error: expect.objectContaining({ code: "Unavailable", data: expect.objectContaining({ reason: "registration" }) }) });
    expect(dirTest.registerAttempts).toBe(3);
    expect(await bodies(name)).toEqual([]);
  });

  it("an attempt that never answers fails at its deadline: the HTTP caller still gets 503, not a hang", async () => {
    const name = fresh();
    dirTest.attemptMs = 50;
    let calls = 0;
    // Before the shard knows its name, so no boot registration runs ahead of the hung one.
    await runInDurableObject(byName(name), (i: Shard) => {
      inner(i).registerOnce = () => {
        calls++;
        return new Promise<void>(() => {});
      };
    });
    const res = await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: name });
    expect(res.status).toBe(503);
    expect(calls).toBe(3);
    expect(await meta(name, "dir_reg_backoff")).toBe("1000");
    expect(await bodies(name)).toEqual([]);
  });

  it("an ack that arrives after its attempt's deadline commits what the failed period held, and clears the failure state", async () => {
    const name = fresh();
    // Attempt 1 is out past its deadline; attempts 2 and 3 fail at once; the test releases attempt 1 once the run failed.
    const late = await lateAck(name);
    const c = await socket(name);
    await step(name, () => late.sent);
    send(c, 1, "m1");
    await step(name, () => late.queued);
    const outcome = await step(name, async (i) => {
      const run = inner(i).regGate.run();
      late.fire(1);
      const o = await run;
      // The ack lands inside the failed period: its end is the test's (time moved, not waited), pushed an hour on in the
      // turn that recorded it, so the period's own attempt cannot run (and close the socket) first.
      inner(i).setMeta("dir_reg_until", String(Date.now() + 3_600_000));
      inner(i).armAlarm();
      return o;
    });
    expect(outcome).toMatchObject({ ok: false, kind: "entered" });
    expect(await meta(name, "dir_reg_backoff")).toBe("1000");
    expect(c.frames.filter((m) => m.t === "mres")).toEqual([]);
    await step(name, () => {
      late.release();
      return late.acked;
    });
    const r = await c.waitFor(is("mres", (m) => m.mid === 1));
    expect((r as { ok: boolean }).ok).toBe(true);
    expect(await bodies(name)).toEqual(["m1"]);
    expect(await meta(name, "dir_registered")).not.toBeNull();
    for (const k of ["dir_reg_backoff", "dir_reg_until", "dir_reg_due", "dir_reg_attempt"]) expect(await meta(name, k), k).toBeNull();
    const after = await runInDurableObject(byName(name), (_i: Shard, s) => s.getWebSockets().map((w) => (w.deserializeAttachment() as { hold?: number }).hold));
    expect(after).toEqual([undefined]);
    c.close();
  });

  it("a run that fails after an earlier attempt's late ack registered the shard commits what waited", async () => {
    const name = fresh();
    // Attempt 1 is out past its deadline; attempt 2 releases it, waits for its ack to land, then fails, as does attempt 3.
    const late = await lateAck(name, async (k, t) => {
      if (k !== 2) return;
      t.release();
      await t.acked;
    });
    const c = await socket(name);
    await step(name, () => late.sent);
    send(c, 1, "m1");
    await step(name, () => late.queued);
    const outcome = await step(name, (i) => {
      const run = inner(i).regGate.run();
      late.fire(1);
      return run;
    });
    // The run itself failed (its three attempts did), with the shard registered by attempt 1's late ack meanwhile.
    expect(outcome).toMatchObject({ ok: false, kind: "entered" });
    const r = await c.waitFor(is("mres", (m) => m.mid === 1));
    expect((r as { ok: boolean }).ok).toBe(true);
    expect(await bodies(name)).toEqual(["m1"]);
    for (const k of ["dir_reg_backoff", "dir_reg_until", "dir_reg_due", "dir_reg_attempt"]) expect(await meta(name, k), k).toBeNull();
    c.close();
  });

  it("a socket closed while a run is in flight after a late ack loses its entries: the run's settlement commits none of them", async () => {
    const name = fresh();
    // Attempt 1 is out past its deadline; attempt 2 releases it, waits for its ack to land (the shard is registered while
    // this run is still in flight), then for the test to close the socket, then fails, as does attempt 3.
    const registered = deferred();
    const proceed = deferred();
    const late = await lateAck(name, async (k, t) => {
      if (k !== 2) return;
      t.release();
      await t.acked;
      registered.resolve();
      await proceed.promise;
    });
    const dropped = await drops(name);
    const c = await socket(name);
    await step(name, () => late.sent);
    send(c, 1, "m1");
    await step(name, () => late.queued);
    let run!: Promise<unknown>;
    await step(name, (i) => {
      run = inner(i).regGate.run();
      late.fire(1);
      return registered.promise;
    });
    expect(await meta(name, "dir_registered")).not.toBeNull();
    c.close();
    await dropped();
    expect(await runInDurableObject(byName(name), (i: Shard) => inner(i).regGate.inFlight)).toBe(true);
    const outcome = await step(name, () => {
      proceed.resolve();
      return run;
    });
    expect(outcome).toMatchObject({ ok: false, kind: "entered" });
    expect(await bodies(name)).toEqual([]);
    expect(await runInDurableObject(byName(name), (i: Shard) => inner(i).pending.length)).toBe(0);
  });

  it("a run that throws (a meta write) after a late ack registered the shard still settles: what waited commits (I12)", async () => {
    const name = fresh();
    // Attempt 1 is out past its deadline; attempt 2 releases it and waits for its ack to land; attempts 2 and 3 fail, and
    // recording the failure state then throws: the run rejects with no outcome while the shard is registered.
    const late = await lateAck(name, async (k, t) => {
      if (k !== 2) return;
      t.release();
      await t.acked;
    });
    await step(name, (i) => {
      const s = inner(i);
      const setMeta = s.setMeta.bind(s);
      s.setMeta = (k: string, v: string) => {
        if (k === "dir_reg_backoff") throw new Error("test: the meta write failed");
        setMeta(k, v);
      };
    });
    const c = await socket(name);
    await step(name, () => late.sent);
    send(c, 1, "m1");
    await step(name, () => late.queued);
    const outcome = await step(name, (i) => {
      const run = inner(i).regGate.run();
      late.fire(1);
      return run;
    });
    // Recording the run's failure threw; it settles as the success the late ack made it.
    expect(outcome).toEqual({ ok: true });
    const r = await c.waitFor(is("mres", (m) => m.mid === 1));
    expect((r as { ok: boolean }).ok).toBe(true);
    expect(await bodies(name)).toEqual(["m1"]);
    expect(await runInDurableObject(byName(name), (i: Shard) => inner(i).pending.length)).toBe(0);
    const holds = await runInDurableObject(byName(name), (_i: Shard, s) => s.getWebSockets().map((w) => (w.deserializeAttachment() as { hold?: number }).hold));
    expect(holds).toEqual([undefined]);
    c.close();
  });

  it("a restored replica target's fresh copy stays owed while registration fails, and is asked for once it succeeds", async () => {
    const name = fresh();
    // The bucket cannot be reached: the boot's registration fails (the failure state starts).
    dirTest.failRegister = 100;
    await runInDurableObject(byName(name), (i: Shard) => inner(i).setShardName(name));
    await settled(name);
    // The restore's `registerInCatalog(true)`: the gate refuses, the request stays owed.
    await runInDurableObject(byName(name), (i: Shard) => inner(i).registerInCatalog(true));
    expect(await meta(name, "bcast_pending")).toBe("resync");
    expect(await meta(name, "dir_registered")).toBeNull();
    expect(await meta(name, "bcast_announced")).toBeNull(); // global:main accepted nothing
    // A later trigger registers: the owed request goes out at once and is cleared only once global:main accepted it.
    dirTest.failRegister = 0;
    await endPeriod(name);
    await runInDurableObject(byName(name), (i: Shard) => inner(i).registerInCatalog(false));
    expect(await meta(name, "dir_registered")).not.toBeNull();
    expect(await meta(name, "bcast_pending")).toBeNull();
    expect(await meta(name, "bcast_announced")).toBe("1");
  });

  it("an action whose mutation the gate refuses throws Unavailable: POST /api/action answers 400 with reason registration, not 503 (BB4)", async () => {
    const name = fresh();
    dirTest.failRegister = 100;
    const res = await SELF.fetch("http://ember/api/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "typed:viaAction", args: { channel: "c" }, shard: name }) });
    // ctx.runMutation threw `Unavailable` with `data.reason = "registration"` (`unwrap`, actions.ts); the action did not
    // catch it, so its failure carries that code and data (§10, §15 row 25), never the internal `gate` field.
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: Record<string, unknown> };
    expect(body).toMatchObject({ ok: false, error: { code: "Unavailable", data: { reason: "registration", retryAfterMs: expect.any(Number) } } });
    expect(body).not.toHaveProperty("gate");
  });

  it("the period's attempt is recorded before it is sent; a boot that finds it unanswered counts it as a failure without calling (D-23)", async () => {
    const name = fresh();
    dirTest.failRegister = 3;
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: name })).status).toBe(503);
    // The period's attempt finds its marker already persisted when it is sent.
    await endPeriod(name);
    const sent = await runInDurableObject(byName(name), async (i: Shard) => {
      const until = inner(i).getMeta("dir_reg_until");
      let marker: string | null = "not sent";
      inner(i).registerOnce = async () => {
        marker = inner(i).getMeta("dir_reg_attempt");
        throw new Error("test: the bucket cannot be reached");
      };
      await inner(i).regGate.run();
      delete (inner(i) as Partial<Inner>).registerOnce;
      return { until, marker, after: inner(i).getMeta("dir_reg_attempt") };
    });
    expect(sent.until).toMatch(/^\d+$/);
    expect(sent.marker).toBe(sent.until);
    expect(sent.after).toBeNull(); // the failure recorded clears it
    // The instance dies with the period's attempt in flight: the marker is set, no outcome recorded. A real eviction,
    // then a request boots a new instance.
    await runInDurableObject(byName(name), (i: Shard) => inner(i).setMeta("dir_reg_attempt", inner(i).getMeta("dir_reg_until")!));
    dirTest.failRegister = 0;
    dirTest.registerAttempts = 0;
    const booted = Date.now();
    await evictDurableObject(byName(name));
    expect((await api("query", { fn: "messages:list", args: { channel: "c" }, shard: name })).status).toBe(200);
    const out = await runInDurableObject(byName(name), (i: Shard) => ({ backoff: inner(i).getMeta("dir_reg_backoff"), attempt: inner(i).getMeta("dir_reg_attempt"), until: Number(inner(i).getMeta("dir_reg_until")) }));
    expect(out).toMatchObject({ backoff: "4000", attempt: null });
    expect(out.until).toBeGreaterThanOrEqual(booted + 4000); // a period from that boot on
    expect(dirTest.registerAttempts).toBe(0);
    expect(await meta(name, "dir_registered")).toBeNull();
  });

  it("the backoff doubles up to 60 s; a success on any path clears the state", async () => {
    const name = fresh();
    dirTest.failRegister = 1000;
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: name })).status).toBe(503);
    const seen: string[] = [];
    for (let n = 0; n < 8; n++) {
      await endPeriod(name);
      await runInDurableObject(byName(name), async (i: Shard) => void (await inner(i).regGate.run()));
      seen.push((await meta(name, "dir_reg_backoff"))!);
    }
    expect(seen).toEqual(["2000", "4000", "8000", "16000", "32000", "60000", "60000", "60000"]);
    dirTest.failRegister = 0;
    await endPeriod(name);
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "y" }, shard: name })).status).toBe(200);
    for (const k of ["dir_reg_backoff", "dir_reg_until", "dir_reg_due", "dir_reg_attempt"]) expect(await meta(name, k), k).toBeNull();
  });
});

describe("held socket mutations (catalog §5 steps 2 and 3, AA2, AA3)", () => {
  it("held with no mres and `hold` set, the alarm armed at ≤ dir_reg_until; the period's success commits them in order and clears `hold`", async () => {
    const name = fresh();
    dirTest.failRegister = 3;
    await heldPeriods(name);
    const c = await socket(name);
    await settled(name);
    const arrived = await arrivals(name);
    send(c, 1, "m1");
    send(c, 2, "m2");
    await arrived(2);
    await settled(name);
    expect(c.frames.filter((m) => m.t === "mres")).toEqual([]);
    const state = await runInDurableObject(byName(name), async (i: Shard, s) => {
      const atts = s.getWebSockets().map((w) => (w.deserializeAttachment() as { hold?: number }).hold);
      return { atts, until: Number(inner(i).getMeta("dir_reg_until")), alarm: await s.storage.getAlarm(), pending: inner(i).pending.length };
    });
    expect(state.atts).toEqual([state.until]);
    expect(state.alarm).not.toBeNull();
    expect(state.alarm!).toBeLessThanOrEqual(state.until);
    expect(state.pending).toBe(2);
    // A mutation arriving inside the period is held too, without an attempt.
    send(c, 3, "m3");
    await arrived(3);
    await settled(name);
    expect(dirTest.registerAttempts).toBe(3);
    dirTest.failRegister = 0;
    await endPeriod(name);
    await runAlarm(byName(name));
    const results = await Promise.all([1, 2, 3].map((mid) => c.waitFor(is("mres", (m) => m.mid === mid))));
    expect(results.map((m) => (m as { ok: boolean }).ok)).toEqual([true, true, true]);
    expect(await bodies(name)).toEqual(["m1", "m2", "m3"]);
    const after = await runInDurableObject(byName(name), (_i: Shard, s) => s.getWebSockets().map((w) => (w.deserializeAttachment() as { hold?: number }).hold));
    expect(after).toEqual([undefined]);
    c.close();
  });

  it("the period's failure closes every holding socket with 1013, removes its entries and cuts it; a socket holding nothing stays open", async () => {
    const name = fresh();
    dirTest.failRegister = 1000;
    await heldPeriods(name);
    const a = await socket(name);
    const b = await socket(name);
    const idle = await socket(name);
    const arrived = await arrivals(name);
    send(a, 1, "a1");
    send(b, 1, "b1");
    send(b, 2, "b2");
    await arrived(3);
    await settled(name);
    const aClosed = closed(a);
    const bClosed = closed(b);
    await endPeriod(name);
    await runAlarm(byName(name));
    expect(await aClosed).toEqual({ code: 1013, reason: "ember: registration pending" });
    expect(await bClosed).toEqual({ code: 1013, reason: "ember: registration pending" });
    expect(a.frames.filter((m) => m.t === "mres")).toEqual([]);
    expect(await runInDurableObject(byName(name), (i: Shard) => ({ pending: inner(i).pending.length, holders: inner(i).holders.size, backoff: inner(i).getMeta("dir_reg_backoff") }))).toEqual({ pending: 0, holders: 0, backoff: "2000" });
    // The idle socket is still served.
    idle.send({ t: "q", qid: 1, fn: "messages:list", args: { channel: "g" } });
    await idle.waitFor(is("qres"));
    // The client resends on a new socket after `ready`; once registered, each commits once.
    dirTest.failRegister = 0;
    await endPeriod(name);
    const a2 = await socket(name);
    send(a2, 1, "a1");
    expect(await a2.waitFor(is("mres", (m) => m.mid === 1))).toMatchObject({ ok: true });
    expect(await bodies(name)).toEqual(["a1"]);
    idle.close();
    a2.close();
  });

  it("the cut marker (BB1): a frame still in the socket's chain at the close (a sensitive check) is dropped, even once the shard registered", async () => {
    const name = fresh();
    dirTest.failRegister = 1000;
    await heldPeriods(name);
    const c = await socket(name);
    const arrived = await arrivals(name);
    send(c, 1, "held");
    await arrived(1);
    await settled(name);
    // The next frame waits in its session check while the period ends.
    const checking = deferred();
    const gate = deferred();
    const done = deferred();
    await step(name, (i) => {
      const s = inner(i);
      const real = s.checkSensitive.bind(i);
      s.checkSensitive = async (fn, att) => {
        if (fn === "messages:send") {
          checking.resolve();
          await gate.promise;
        }
        return real(fn, att);
      };
      const handleOne = s.handleOne.bind(i);
      s.handleOne = async (ws, msg) => {
        await handleOne(ws, msg);
        if (msg.t === "mut" && msg.mid === 2) done.resolve();
      };
    });
    send(c, 2, "later");
    await step(name, () => checking.promise);
    const gone = closed(c);
    await endPeriod(name);
    await runAlarm(byName(name));
    expect((await gone).code).toBe(1013);
    // Another trigger registers the shard before the frame reaches `enqueue`.
    dirTest.failRegister = 0;
    await endPeriod(name);
    await runInDurableObject(byName(name), async (i: Shard) => void (await inner(i).regGate.run()));
    expect(await meta(name, "dir_registered")).not.toBeNull();
    // The frame leaves its session check and is handled to its end: dropped, as its socket is cut.
    await step(name, () => {
      gate.resolve();
      return done.promise;
    });
    expect(await bodies(name)).toEqual([]);
  });

  it("a socket the client closes loses its held entries (webSocketClose) and is cut; the others commit", async () => {
    const name = fresh();
    dirTest.failRegister = 1000;
    await heldPeriods(name);
    const a = await socket(name);
    const b = await socket(name);
    const arrived = await arrivals(name);
    const dropped = await drops(name);
    send(a, 1, "from-a");
    send(b, 1, "from-b");
    await arrived(2);
    await settled(name);
    a.close();
    await dropped();
    expect(await runInDurableObject(byName(name), (i: Shard) => inner(i).pending.length)).toBe(1);
    dirTest.failRegister = 0;
    await endPeriod(name);
    await runAlarm(byName(name));
    expect(await b.waitFor(is("mres", (m) => m.mid === 1))).toMatchObject({ ok: true });
    expect(await bodies(name)).toEqual(["from-b"]);
    b.close();
  });

  it("the boot scan (AA2, BB3): a socket carrying `hold` after an eviction is cut and closed at the period's end; a registered shard closes it at once", async () => {
    const name = fresh();
    dirTest.failRegister = 1000;
    await heldPeriods(name);
    const c = await socket(name);
    const arrived = await arrivals(name);
    send(c, 1, "lost");
    await arrived(1);
    await settled(name);
    // A hibernation eviction: memory (the held entry, the holders, the cut set) is gone; the socket and its attachment's
    // `hold` survive. A later mutation of that socket wakes the shard, whose boot scan cuts the socket first: the
    // mutation must not commit before the client resends the lost one.
    await evictDurableObject(byName(name));
    send(c, 2, "after");
    await handled(c);
    expect(c.frames.filter((m) => m.t === "mres")).toEqual([]);
    await runInDurableObject(byName(name), (i: Shard) => {
      expect(inner(i).pending).toEqual([]);
      const [ws] = (i as unknown as { ctx: DurableObjectState }).ctx.getWebSockets();
      expect(inner(i).cut.has(ws!)).toBe(true);
      expect([...inner(i).holders.values()]).toEqual(["lost"]);
    });
    // The period's attempt hangs (the bucket never answers) until the test fires its deadline: the lost socket is closed
    // at the period's end, before the attempt answers, since nothing of it can commit (BB3, row 28's 90 s, D-44).
    const deadline = deadlines();
    const hung = deferred();
    await step(name, (i) => {
      inner(i).registerOnce = () => {
        hung.resolve();
        return new Promise<void>(() => {});
      };
    });
    const gone = closed(c);
    await endPeriod(name);
    const alarm = runDurableObjectAlarm(byName(name));
    await step(name, () => hung.promise);
    // While that attempt is still out, the lost socket is already closed and no longer held.
    const during = await runInDurableObject(byName(name), (i: Shard) => ({ inFlight: inner(i).regGate.inFlight, holders: inner(i).holders.size }));
    expect(during).toEqual({ inFlight: true, holders: 0 });
    expect((await gone).code).toBe(1013);
    // The attempt's deadline: the period's attempt fails.
    const outcome = await step(name, (i) => {
      const run = inner(i).regGate.run();
      deadline.fire(1);
      return run;
    });
    expect(outcome).toMatchObject({ ok: false, kind: "failed" });
    await alarm;
    expect(await bodies(name)).toEqual([]);

    // A boot that finds the shard registered (a crash between clearing the state and clearing `hold`): closed at once.
    const other = fresh();
    dirTest.failRegister = 1000;
    await heldPeriods(other);
    const d = await socket(other);
    const arrivedOther = await arrivals(other);
    send(d, 1, "x");
    await arrivedOther(1);
    await settled(other);
    const dGone = closed(d);
    dirTest.failRegister = 0;
    await runInDurableObject(byName(other), (i: Shard) => inner(i).setMeta("dir_registered", String(Date.now())));
    await evictDurableObject(byName(other));
    expect((await api("query", { fn: "messages:list", args: { channel: "c" }, shard: other })).status).toBe(200);
    expect((await dGone).code).toBe(1013);
    expect(await meta(other, "dir_reg_backoff")).toBeNull();
  });
});

describe("one failure-state rule for every trigger (BB2), and the idle retry", () => {
  it("inside the period a due job is deferred 30 s and an import refused, with no attempt; the idle alarm then registers", async () => {
    const name = fresh();
    dirTest.failRegister = 1000;
    const period = await heldPeriods(name);
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: name })).status).toBe(503);
    const own = await period();
    expect(own.alarm).toBe(own.due);
    // Idle (nothing held, no job yet: no other alarm source): the alarm is the idle retry at dir_reg_due, past the period.
    const idle = await runInDurableObject(byName(name), async (i: Shard, s) => ({ alarm: await s.storage.getAlarm(), due: Number(inner(i).getMeta("dir_reg_due")), until: Number(inner(i).getMeta("dir_reg_until")) }));
    expect(idle.alarm).toBe(idle.due);
    expect(idle.due).toBeGreaterThan(idle.until);
    const attempts = dirTest.registerAttempts;
    const { id } = await byName(name).enqueueJob(name, { fn: "jobs:record", args: { label: "gated" }, runAt: Date.now() + 60_000 });
    await runInDurableObject(byName(name), async (i: Shard, s) => {
      s.storage.sql.exec("UPDATE _jobs SET run_at = ? WHERE job_id = ?", Date.now() - 1, id);
      await i.alarm();
      const job = s.storage.sql.exec("SELECT state, attempts, run_at FROM _jobs WHERE job_id = ?", id).one() as { state: string; attempts: number; run_at: number };
      expect([job.state, job.attempts]).toEqual(["pending", 0]);
      expect(job.run_at).toBeGreaterThan(Date.now() + 20_000);
    });
    expect(await byName(name).importBegin(name, { tables: ["messages"] })).toMatchObject({ ok: false, code: "Unavailable" });
    expect(dirTest.registerAttempts).toBe(attempts);
    dirTest.failRegister = 0;
    await runInDurableObject(byName(name), (i: Shard) => {
      inner(i).setMeta("dir_reg_due", String(Date.now() - 1));
      inner(i).setMeta("dir_reg_until", String(Date.now() - 1));
    });
    await runAlarm(byName(name));
    expect(await meta(name, "dir_registered")).not.toBeNull();
    expect(await meta(name, "dir_reg_due")).toBeNull();
  });
});

describe("forward-or-refuse (catalog §4.2)", () => {
  /**
   * A shard that persisted another incarnation (§9.5) in an environment whose secret is gone: its bucket refuses the
   * stale layout, and global:main, in `global`, answers today's ack. The layout is persisted before the name, whose
   * arrival starts the first registration (in `global` it would register through global:main and skip the bucket).
   */
  async function stale(name: string): Promise<void> {
    delete dirTest.layout;
    await runInDurableObject(byName(name), (i: Shard) => {
      inner(i).setMeta("dir_layout", JSON.stringify({ ...REC, incarnation: "other-inc" }));
      (i as unknown as { dirLayoutMemo: unknown }).dirLayoutMemo = undefined;
      inner(i).setShardName(name);
    });
  }

  it("a bucket refusal goes to global:main, which in `global` answers today's ack: catalog_registered opens the gate", async () => {
    const name = fresh("fwd");
    dirTest.failRegister = 0; // counts the attempts: the shard goes through §4.2's path (its bucket, then the forward)
    await stale(name);
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: name })).status).toBe(200);
    expect(dirTest.registerAttempts).toBeGreaterThanOrEqual(1);
    expect(await meta(name, "dir_registered")).toBeNull();
    expect(await meta(name, "catalog_registered")).not.toBeNull();
    expect((await rows("global:main", "SELECT shard FROM _ember_shard_directory WHERE shard = ?", name)).length).toBe(1);
    // That ack counts for the daily re-registration: no bucket or global:main call at every boot.
    expect(await runInDurableObject(byName(name), (i: Shard) => inner(i).registrationDue())).toBe(false);
  });

  it("the alarm's retry answered by a `global`-mode ack carries the restore's owed resync in its one registerShard call (CodeRabbit r4839083199)", async () => {
    const name = fresh("fwd");
    // The restore's resync while the bucket cannot be reached: the gate refuses, the request stays owed.
    dirTest.failRegister = 100;
    await stale(name);
    await settled(name);
    await runInDurableObject(byName(name), (i: Shard) => inner(i).registerInCatalog(true));
    expect(await meta(name, "bcast_pending")).toBe("resync");
    // The alarm's idle retry: the bucket refuses the stale layout, global:main (in `global`) answers today's ack.
    dirTest.failRegister = 0;
    dirTest.registerShardCalls = [];
    await runInDurableObject(byName(name), (i: Shard) => {
      inner(i).setMeta("dir_reg_due", String(Date.now() - 1));
      inner(i).setMeta("dir_reg_until", String(Date.now() - 1));
    });
    await runAlarm(byName(name));
    expect(await meta(name, "catalog_registered")).not.toBeNull();
    expect(await meta(name, "dir_registered")).toBeNull();
    // Nothing more goes out in the background: no announcement, registration or gate run is left in flight.
    await step(name, async (i) => {
      const s = inner(i);
      await Promise.all([s.announcing, s.registering, s.regGate.inFlight ? s.regGate.run() : null]);
    });
    // And none is left to start: the gate is idle after every run settles, and no re-registration is due (the alarm's
    // idle retry has nothing to send), so no later trigger can add a call the assertion below would miss (Gitar).
    await settled(name);
    expect(await runInDurableObject(byName(name), (i: Shard) => ({ inFlight: inner(i).regGate.inFlight, due: inner(i).registrationDue() }))).toEqual({ inFlight: false, due: false });
    expect(dirTest.registerShardCalls).toEqual([{ shard: name, opts: { resync: true } }]);
    expect(await meta(name, "bcast_pending")).toBeNull();
    expect(await meta(name, "bcast_announced")).toBe("1");
  });

  it("an RPC failure (not a refusal) is a failed attempt: no forward", async () => {
    const name = fresh("fwd");
    dirTest.failRegister = 3;
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: name })).status).toBe(503);
    expect((await rows("global:main", "SELECT shard FROM _ember_shard_directory WHERE shard = ?", name)).length).toBe(0);
  });
});

describe("restorePrepare of global:main: the root record (catalog §4.6, V10, V13)", () => {
  const restore = () =>
    SELF.fetch("http://ember/api/_ember/restore", {
      method: "POST",
      headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
      body: JSON.stringify({ shard: "global:main", bookmark: "0000000a-0000000b-0000000c-0123456789abcdef" }),
    });

  it("refused after 3 unreachable attempts: Unavailable (503 directory_unavailable), nothing scheduled", async () => {
    dirTest.failRestoreRecord = 3;
    const err = await gm()
      .restorePrepare("global:main", "0000000a-0000000b-0000000c-0123456789abcdef", "t")
      .then(() => null, (e: unknown) => String(e));
    expect(err).toMatch(/directory_unavailable/);
    expect(dirTest.failRestoreRecord).toBe(0);
    expect(await meta("global:main", "restore_pending")).toBeNull();
    dirTest.failRestoreRecord = 3;
    const res = await restore();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: "directory_unavailable" } });
    expect(await meta("global:main", "restore_pending")).toBeNull();
  });

  it("the third attempt reaches the root: it records the restore and raises bcast_floor before anything is scheduled; `start` then reads it (F7)", async () => {
    const before = (await root().dirStartCheck({ p: DIR_PROTOCOL })) as { restores: number };
    dirTest.failRestoreRecord = 2;
    // Local workerd has no PITR: the scheduling itself fails afterwards (501), the root record stays (the root is never restored).
    expect((await restore()).status).toBe(501);
    expect(dirTest.failRestoreRecord).toBe(0);
    expect(await root().dirStartCheck({ p: DIR_PROTOCOL })).toMatchObject({ ok: true, restores: before.restores + 1 });
    expect((await rows("_dir:root", "SELECT v FROM _ember_rt_meta WHERE k = 'bcast_floor'"))[0]?.v).toBe("1");
  });
});

describe("`start` waits for a restore of global:main (catalog §4.6, §9.1, F6, F7)", () => {
  type GmInner = { setMeta(k: string, v: string): void; deleteMeta(k: string): void };
  const gmInner = (i: Shard) => i as unknown as GmInner;
  const startReq = () =>
    SELF.fetch("http://ember/api/_ember/shards/migration", {
      method: "POST",
      headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
      body: JSON.stringify({ start: true, cli: 32, n: N, incarnation: REC.incarnation }),
    });

  it("under the test flag, capabilities advertise `shards-migration-start`, `shards-migration-copy` (level 26) `shards-losses` (level 29), `shards-buckets` (level 30), `replicas/migration` (level 31, #220) and `shards-occupancy-cross-check` (level 32, current)", async () => {
    const res = await SELF.fetch("http://ember/api/_ember/capabilities", { headers: { authorization: "Bearer admin-secret" } });
    expect(await res.json()).toMatchObject({ ok: true, level: 53, features: expect.arrayContaining(["shards-migration", "shards-migration-start", "shards-migration-copy", "shards-migrate", "shards-losses", "shards-buckets", "replicas/migration", "shards-occupancy-cross-check", "shards-report", "auth-revoke-derived", "auth/events/skip", "auth/status-shards", "auth/users-cursor", "keys/rotate-shards"]) });
  });

  it("while a restore is pending: POST start is 409 directory_busy, and nothing is recorded on global:main", async () => {
    await runInDurableObject(gm(), (i: Shard) => gmInner(i).setMeta("restore_pending", "test-nonce"));
    const before = await rows("global:main", "SELECT k, v FROM _ember_rt_meta ORDER BY k");
    try {
      const res = await startReq();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, error: { code: "directory_busy" } });
      expect(await rows("global:main", "SELECT k, v FROM _ember_rt_meta ORDER BY k")).toEqual(before);
    } finally {
      await runInDurableObject(gm(), (i: Shard) => gmInner(i).deleteMeta("restore_pending"));
    }
  });
});
