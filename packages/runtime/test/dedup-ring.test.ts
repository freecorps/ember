// Mutation outcomes in the change-log ring (feature "ack"): a socket mutation's outcome rides in its commit's ring
// row, so retries are deduped with no dedup row; the client's ack lets the shard forget it, and only outcomes never
// acknowledged move to the dedup generation tables when their slot is reused (test worker: changeLogVersions = 5).
import { frozenRangeMarker, verifyRangeRestart, rangeRetryKey, type RangePrior } from "@freecorps/ember-server";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../src/protocol.ts";
import { DEDUP_RETENTION_MS, type Shard } from "../src/shard.ts";
import { confirmSealedRange, sealRangeTurn, readSealedRange } from "../src/range-history.ts";
import { directRangeMutation } from "../src/range-outcomes.ts";
import { functionsV1, schemaV1 } from "./app.ts";
import { rangeDispatch } from "../src/range-dispatch.ts";
import { RangeRouter, rangeOwnerName } from "../src/ranges.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { effect, fixture, route as binding } from "./range-retention.ts";
import { api, connect, hello, is, shardStub, type Client } from "./helpers.ts";

type Mres = Extract<ServerMessage, { t: "mres" }>;

const RING = 5;

/** Commits `n` versions through HTTP (no dedup), one per call. */
async function commits(shard: string, n: number) {
  for (let i = 0; i < n; i++) {
    const r = await api("mutation", { fn: "messages:send", args: { channel: "filler", body: `f${i}` }, shard });
    expect(r.body.ok).toBe(true);
  }
}

/** Rows of the newest dedup generation for `mid` (qidKey form). */
async function spilled(shard: string, mid: string): Promise<number> {
  return runInDurableObject(shardStub(shard), (instance: Shard) => {
    const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
    const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_ember_dedup%'").toArray();
    let n = 0;
    for (const t of tables) n += sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${t.name} WHERE mid = ?`, JSON.stringify(mid)).toArray()[0]!.n;
    return n;
  });
}

async function mutate(c: Client, mid: string, body: string): Promise<Mres> {
  c.send({ t: "mut", mid, fn: "messages:send", args: { channel: "ring", body } });
  return c.waitFor<Mres>(is("mres", (m) => m.mid === mid));
}

describe("outcomes in the change-log ring", () => {
  it("negotiates the feature", async () => {
    const c = await connect("chat:ring-ready");
    expect((await hello(c, "dev", undefined, ["ack"])).features).toEqual(["ack"]);
    c.close();
  });

  it("a retry is deduped from the ring (no dedup row), then from the generations once its slot is reused", async () => {
    const shard = "chat:ring-unacked";
    const c1 = await connect(shard);
    await hello(c1, "dev-1", "good:dan", ["ack"]);
    const first = await mutate(c1, "a", "once");
    expect(first).toMatchObject({ ok: true });
    expect(await spilled(shard, "a")).toBe(0);
    c1.close();
    // Retry while the ring still holds it.
    const c2 = await connect(shard);
    await hello(c2, "dev-1", "good:dan", ["ack"]);
    expect(await mutate(c2, "a", "once")).toEqual(first);
    // Reuse its slot: the outcome was never acknowledged, so it moves to the dedup table and stays findable.
    await commits(shard, RING + 1);
    expect(await spilled(shard, "a")).toBe(1);
    expect(await mutate(c2, "a", "once")).toEqual(first);
    const list = await api("query", { fn: "messages:list", args: { channel: "ring" }, shard });
    expect(list.body.value).toHaveLength(1);
    c2.close();
  });

  it("an acknowledged outcome is forgotten when its slot is reused: never a dedup row", async () => {
    const shard = "chat:ring-acked";
    const c = await connect(shard);
    await hello(c, "dev-1", "good:dan", ["ack"]);
    const first = await mutate(c, "b", "once");
    c.send({ t: "ack", mids: ["b"] });
    // Still in the ring: a retry (which an honest client would not send) is deduped.
    expect(await mutate(c, "b", "once")).toEqual(first);
    await commits(shard, RING + 1);
    expect(await spilled(shard, "b")).toBe(0);
    c.close();
  });

  it("acks of another client or identity, or for unknown mids, change nothing", async () => {
    const shard = "chat:ring-foreign";
    const owner = await connect(shard);
    await hello(owner, "dev-1", "good:dan", ["ack"]);
    await mutate(owner, "c", "once");
    const other = await connect(shard);
    await hello(other, "dev-2", "good:dan", ["ack"]);
    other.send({ t: "ack", mids: ["c", "nope"] });
    const intruder = await connect(shard);
    await hello(intruder, "dev-1", "good:eve", ["ack"]);
    intruder.send({ t: "ack", mids: ["c"] });
    await commits(shard, RING + 1);
    expect(await spilled(shard, "c")).toBe(1);
    owner.close();
    other.close();
    intruder.close();
  });

  it("acks waiting in a socket's attachment survive an eviction; with the socket gone they only cost the spill", async () => {
    const shard = "chat:ring-evicted";
    const c = await connect(shard);
    await hello(c, "dev-1", "good:dan", ["ack"]);
    const kept = await mutate(c, "d1", "kept");
    c.send({ t: "ack", mids: ["d1"] });
    await new Promise((r) => setTimeout(r, 20));
    await evictDurableObject(shardStub(shard));
    await commits(shard, RING + 1);
    expect(await spilled(shard, "d1")).toBe(0);
    expect(kept.ok).toBe(true);

    const lost = await mutate(c, "d2", "lost");
    c.send({ t: "ack", mids: ["d2"] });
    await new Promise((r) => setTimeout(r, 20));
    c.close();
    await new Promise((r) => setTimeout(r, 20));
    await evictDurableObject(shardStub(shard));
    await commits(shard, RING + 1);
    expect(await spilled(shard, "d2")).toBe(1);
    const again = await connect(shard);
    await hello(again, "dev-1", "good:dan", ["ack"]);
    expect(await mutate(again, "d2", "lost")).toEqual(lost);
    again.close();
  });

  it("acks written into a ring row survive an eviction", async () => {
    const shard = "chat:ring-durable";
    const c = await connect(shard);
    await hello(c, "dev-1", "good:dan", ["ack"]);
    await mutate(c, "e", "once");
    c.send({ t: "ack", mids: ["e"] });
    await new Promise((r) => setTimeout(r, 20));
    // The next commit carries the ack; then the object restarts and loads the ring from storage.
    await commits(shard, 1);
    await evictDurableObject(shardStub(shard));
    await commits(shard, RING + 1);
    expect(await spilled(shard, "e")).toBe(0);
  });
});

/** A socket mutation by name, its `mres`. */
async function call(c: Client, mid: string, fn: string, args: Record<string, unknown>): Promise<Mres> {
  c.send({ t: "mut", mid, fn, args });
  return c.waitFor<Mres>(is("mres", (m) => m.mid === mid));
}

/** Whether the shard has marked `(identity, clientId)` as having spilled outcomes (each of its mutations then looks). */
async function marked(shard: string, identity: string, clientId: string): Promise<boolean | undefined> {
  return runInDurableObject(shardStub(shard), (instance: Shard) => (instance as unknown as { spilledClients: Map<string, boolean> }).spilledClients.get(`${identity}\n${clientId}`));
}

describe("outcomes with no effect (nothing written, or an error)", () => {
  it("never become dedup rows nor mark the client, and a retry still gets the same outcome", async () => {
    const shard = "chat:volatile";
    const c1 = await connect(shard);
    await hello(c1, "dev-v", "good:dan", ["ack"]);
    const noop = await call(c1, "n1", "misc:noop", {});
    const failed = await call(c1, "f1", "messages:send", { channel: "v", body: "fail" });
    expect(noop).toMatchObject({ ok: true, value: null });
    expect(failed).toMatchObject({ ok: false });
    expect(await spilled(shard, "n1")).toBe(0);
    expect(await spilled(shard, "f1")).toBe(0);
    expect(await marked(shard, "dan", "dev-v")).not.toBe(true);
    // The mres was "lost": the client resends on a new socket and gets the very same answers.
    c1.close();
    const c2 = await connect(shard);
    await hello(c2, "dev-v", "good:dan", ["ack"]);
    expect(await call(c2, "n1", "misc:noop", {})).toEqual(noop);
    expect(await call(c2, "f1", "messages:send", { channel: "v", body: "fail" })).toEqual(failed);
    // Slots reused without an ack: still no dedup row (re-running changes nothing).
    await commits(shard, RING + 1);
    expect(await spilled(shard, "n1")).toBe(0);
    expect(await spilled(shard, "f1")).toBe(0);
    expect(await marked(shard, "dan", "dev-v")).not.toBe(true);
    const list = await api("query", { fn: "messages:list", args: { channel: "v" }, shard });
    expect(list.body.value).toEqual([]);
    c2.close();
  });

  it("a later commit's ring row carries them: an eviction keeps the outcome; an ack forgets it", async () => {
    const shard = "chat:volatile-evicted";
    const c = await connect(shard);
    await hello(c, "dev-w", "good:dan", ["ack"]);
    const kept = await call(c, "k1", "misc:noop", {});
    const acked = await call(c, "k2", "misc:noop", {});
    c.send({ t: "ack", mids: ["k2"] });
    await new Promise((r) => setTimeout(r, 20));
    await commits(shard, 1);
    await evictDurableObject(shardStub(shard));
    expect(await call(c, "k1", "misc:noop", {})).toEqual(kept);
    // Acknowledged: forgotten (an honest client never resends it; this one runs again, harmlessly, at a new version).
    const again = await call(c, "k2", "misc:noop", {});
    expect(again).toMatchObject({ ok: true, value: null });
    expect(acked).toMatchObject({ ok: true });
    await commits(shard, RING + 1);
    expect(await spilled(shard, "k1")).toBe(0);
    c.close();
  });

  it("a socket mutation that only schedules a job (no row change) still has its outcome kept durably: exactly once", async () => {
    const shard = "chat:volatile-jobs";
    const c1 = await connect(shard);
    await hello(c1, "dev-j", "good:dan", ["ack"]);
    const first = await call(c1, "j1", "jobs:later", { label: "once" });
    expect(first.ok).toBe(true);
    expect(await spilled(shard, "j1")).toBe(1);
    c1.close();
    await evictDurableObject(shardStub(shard));
    const c2 = await connect(shard);
    await hello(c2, "dev-j", "good:dan", ["ack"]);
    expect(await call(c2, "j1", "jobs:later", { label: "once" })).toEqual(first);
    const jobs = (await shardStub(shard).inspect()).jobs.filter((j) => j.fn === "jobs:record");
    expect(jobs).toHaveLength(1);
    c2.close();
  });

  it("an effect-free outcome rides in exactly one ring row (the next one), not in every later one", async () => {
    const shard = "chat:volatile-once";
    const c = await connect(shard);
    await hello(c, "dev-o", "good:dan", ["ack"]);
    await call(c, "o1", "misc:noop", {});
    await call(c, "o2", "messages:send", { channel: "o", body: "fail" });
    // Fewer commits than the ring holds: every row they wrote is still there to look at.
    await commits(shard, RING - 1);
    const carried = await runInDurableObject(shardStub(shard), (instance: Shard) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      const rows = sql.exec<{ dedup: string | null }>("SELECT dedup FROM _ember_changes").toArray();
      const mids = rows.flatMap((r) => (r.dedup ? (JSON.parse(r.dedup) as Array<[string, string, string]>).map((e) => e[2]) : []));
      return { o1: mids.filter((m) => m === JSON.stringify("o1")).length, o2: mids.filter((m) => m === JSON.stringify("o2")).length, volatile: (instance as unknown as { volatile: Map<string, unknown> }).volatile.size };
    });
    expect(carried).toEqual({ o1: 1, o2: 1, volatile: 0 });
    // Still deduped from that row.
    expect(await call(c, "o1", "misc:noop", {})).toMatchObject({ ok: true, value: null });
    c.close();
  });

  it("in a commit with changes, an error's outcome rides in the ring row and is not spilled when the slot is reused", async () => {
    const shard = "chat:volatile-ring";
    const c = await connect(shard);
    await hello(c, "dev-r", "good:dan", ["batch", "ack"]);
    // One frame: both mutations land in one group-commit batch (one ring row).
    c.send(JSON.stringify([{ t: "mut", mid: "ok1", fn: "messages:send", args: { channel: "vr", body: "yes" } }, { t: "mut", mid: "bad1", fn: "messages:send", args: { channel: "vr", body: "fail" } }]));
    const ok = await c.waitFor<Mres>(is("mres", (m) => m.mid === "ok1"));
    const bad = await c.waitFor<Mres>(is("mres", (m) => m.mid === "bad1"));
    expect(ok.ok).toBe(true);
    expect(bad.ok).toBe(false);
    expect(await call(c, "bad1", "messages:send", { channel: "vr", body: "fail" })).toEqual(bad);
    await commits(shard, RING + 1);
    // Never acknowledged: the effectful one moves to the dedup table, the error does not.
    expect(await spilled(shard, "ok1")).toBe(1);
    expect(await spilled(shard, "bad1")).toBe(0);
    expect(await call(c, "ok1", "messages:send", { channel: "vr", body: "yes" })).toEqual(ok);
    c.close();
  });

  it("a plain auth renewal keeps the socket's \"ack\": effect-free outcomes after it still write no dedup row", async () => {
    const shard = "chat:volatile-renewed";
    const c = await connect(shard);
    await hello(c, "dev-r", "sess:dan:s1:100", ["ack"]);
    // The refresh path: `auth` with the new token, no features repeated.
    c.send({ t: "auth", token: "sess:dan:s1:200" });
    const noop = await call(c, "r1", "misc:noop", {});
    expect(noop).toMatchObject({ ok: true });
    await commits(shard, RING + 1);
    expect(await spilled(shard, "r1")).toBe(0);
    c.close();
  });

  it("for a client without \"ack\" they stay in the dedup generations: a retry after the slot is reused (or an eviction) gets the same outcome", async () => {
    const shard = "chat:volatile-no-ack";
    const c1 = await connect(shard);
    await hello(c1, "dev-x", "good:dan", ["batch"]);
    const noop = await call(c1, "x1", "misc:noop", {});
    // In a commit with changes: the error rides in the ring row, unflagged.
    c1.send(JSON.stringify([{ t: "mut", mid: "x2", fn: "messages:send", args: { channel: "xa", body: "yes" } }, { t: "mut", mid: "x3", fn: "messages:send", args: { channel: "xa", body: "fail" } }]));
    await c1.waitFor<Mres>(is("mres", (m) => m.mid === "x2"));
    const bad = await c1.waitFor<Mres>(is("mres", (m) => m.mid === "x3"));
    expect(bad.ok).toBe(false);
    expect(await spilled(shard, "x1")).toBe(1);
    await commits(shard, RING + 1);
    expect(await spilled(shard, "x3")).toBe(1);
    c1.close();
    await evictDurableObject(shardStub(shard));
    const c2 = await connect(shard);
    await hello(c2, "dev-x", "good:dan", ["batch"]);
    expect(await call(c2, "x1", "misc:noop", {})).toEqual(noop);
    expect(await call(c2, "x3", "messages:send", { channel: "xa", body: "fail" })).toEqual(bad);
    c2.close();
  });

  it("a burst of large ones never makes the ring row that carries them too big: the commits keep working", async () => {
    const shard = "chat:volatile-burst";
    const c = await connect(shard);
    await hello(c, "dev-b", "good:dan", ["ack"]);
    // 160 outcomes of ~15 K each (~2.4 MB together): more than one 2 MB value if they all waited for one row.
    const big = "x".repeat(15_000);
    for (let i = 0; i < 160; i++) c.send({ t: "mut", mid: `b${i}`, fn: "misc:echo", args: { s: big } });
    const last = await c.waitFor<Mres>(is("mres", (m) => m.mid === "b159"));
    expect(last).toMatchObject({ ok: true, value: big });
    // The next commit (an unrelated write) carries the ones in memory and succeeds.
    const w = await call(c, "w1", "messages:send", { channel: "burst", body: "after" });
    expect(w.ok).toBe(true);
    const longest = await runInDurableObject(shardStub(shard), (instance: Shard) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      return sql.exec<{ n: number | null }>("SELECT MAX(length(dedup)) AS n FROM _ember_changes").toArray()[0]!.n ?? 0;
    });
    expect(longest).toBeGreaterThan(0);
    expect(longest).toBeLessThan(1_000_000);
    // The newest ones rode in that row: still deduped.
    expect(await call(c, "b159", "misc:echo", { s: big })).toEqual(last);
    // A larger one than a single entry may be in memory goes to the dedup table instead.
    const huge = await call(c, "b-huge", "misc:echo", { s: "y".repeat(40_000) });
    expect(await spilled(shard, "b-huge")).toBe(1);
    expect(await call(c, "b-huge", "misc:echo", { s: "y".repeat(40_000) })).toEqual(huge);
    for (let i = 0; i < 160; i++) c.send({ t: "mut", mid: `c${i}`, fn: "misc:echo", args: { s: big } });
    await c.waitFor<Mres>(is("mres", (m) => m.mid === "c159"));
    const state = await runInDurableObject(shardStub(shard), (instance: Shard) => {
      const i = instance as unknown as { volatile: Map<string, unknown>; volatileUnits: number };
      return { size: i.volatile.size, units: i.volatileUnits };
    });
    expect(state.units).toBeLessThanOrEqual(256 * 1024);
    expect(state.size).toBeLessThan(160);
    const list = await api("query", { fn: "messages:list", args: { channel: "burst" }, shard });
    expect(list.body.value).toHaveLength(1);
    c.close();
  });

  it("a commit whose own outcomes are large leaves the ones in memory for a later row: its value stays bounded", async () => {
    const shard = "chat:volatile-big-commit";
    const c = await connect(shard);
    await hello(c, "dev-g", "good:dan", ["ack", "batch"]);
    const big = "x".repeat(15_000);
    // ~255 K units waiting in memory.
    for (let i = 0; i < 16; i++) c.send({ t: "mut", mid: `v${i}`, fn: "misc:echo", args: { s: big } });
    await c.waitFor<Mres>(is("mres", (m) => m.mid === "v15"));
    const waiting = await runInDurableObject(shardStub(shard), (instance: Shard) => (instance as unknown as { volatile: Map<string, unknown> }).volatile.size);
    expect(waiting).toBe(16);
    // One commit (one frame) with ~600 K units of outcomes of its own: no room for the ones in memory.
    c.send(JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ t: "mut", mid: `w${i}`, fn: "misc:echoWrite", args: { s: big } }))));
    const lastW = await c.waitFor<Mres>(is("mres", (m) => m.mid === "w39"));
    // `waitFor` took the last one off `frames`.
    const own = [...c.frames.filter((m): m is Mres => m.t === "mres" && String(m.mid).startsWith("w")), lastW];
    expect(own).toHaveLength(40);
    expect(own.every((m) => m.ok)).toBe(true);
    const after = await runInDurableObject(shardStub(shard), (instance: Shard) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      const longest = sql.exec<{ n: number | null }>("SELECT MAX(length(dedup)) AS n FROM _ember_changes").toArray()[0]!.n ?? 0;
      return { longest, waiting: (instance as unknown as { volatile: Map<string, unknown> }).volatile.size };
    });
    // Its own 40 outcomes only (~600 KB): the 16 in memory (~240 KB more) were not added to it.
    expect(after.longest).toBeLessThan(40 * 15_000 + 60_000);
    expect(after.waiting).toBe(16);
    // A small later commit carries them; they are still deduped.
    expect((await call(c, "s1", "messages:send", { channel: "big", body: "after" })).ok).toBe(true);
    const gone = await runInDurableObject(shardStub(shard), (instance: Shard) => (instance as unknown as { volatile: Map<string, unknown> }).volatile.size);
    expect(gone).toBe(0);
    // Another argument: a re-run would answer with it, the stored outcome answers with the first one.
    expect(await call(c, "v15", "misc:echo", { s: "other" })).toMatchObject({ ok: true, value: big });
    c.close();
  });

  it("sizes are what the row writes (JSON escapes included): outcomes full of control characters do not overfill it", async () => {
    const shard = "chat:volatile-escapes";
    const c = await connect(shard);
    await hello(c, "dev-e", "good:dan", ["ack", "batch"]);
    // ~240 K units of plain outcomes in memory.
    const big = "x".repeat(15_000);
    for (let i = 0; i < 16; i++) c.send({ t: "mut", mid: `p${i}`, fn: "misc:echo", args: { s: big } });
    await c.waitFor<Mres>(is("mres", (m) => m.mid === "p15"));
    // A commit whose 20 outcomes are ~264 K units raw but ~308 K once written (each U+0001 is 7 characters there).
    const ctl = "\u0001".repeat(2_200);
    c.send(JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ t: "mut", mid: `k${i}`, fn: "misc:echoWrite", args: { s: ctl } }))));
    const lastK = await c.waitFor<Mres>(is("mres", (m) => m.mid === "k19"));
    expect([...c.frames.filter((m): m is Mres => m.t === "mres" && String(m.mid).startsWith("k")), lastK].filter((m) => m.ok)).toHaveLength(20);
    const after = await runInDurableObject(shardStub(shard), (instance: Shard) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      const longest = sql.exec<{ n: number | null }>("SELECT MAX(length(dedup)) AS n FROM _ember_changes").toArray()[0]!.n ?? 0;
      return { longest, waiting: (instance as unknown as { volatile: Map<string, unknown> }).volatile.size };
    });
    // Together they would pass the row's budget (512 K units): the row holds the commit's own only.
    expect(after.longest).toBeLessThan(20 * 2_200 * 7 + 40_000);
    expect(after.waiting).toBe(16);
    c.close();
  });
});

// The fixture supplies quiescence, an independent inventory and trusted transport.
it("replays pre-upgrade outcomes from the old ring and both generations on a static owner", async () => {
  const shard = "chat:frozen-history", clientId = "phone";
  const stub = shardStub(shard);
  const client = await connect(shard);
  await hello(client, clientId, undefined, ["ack"]);
  const previous = await mutate(client, "1", "previous");
  await commits(shard, RING);
  type Source = {
    instance: string;
    rotateDedup(now: number): boolean;
    dedupLookup(identity: string, client: string, mid: string): string | null;
    driver: DoSqlDriver;
  };
  const source = (instance: Shard) => instance as unknown as Source;
  expect(await runInDurableObject(stub, (i: Shard) =>
    source(i).rotateDedup(Date.now() + DEDUP_RETENTION_MS + 1))).toBe(true);
  const current = await mutate(client, "2", "current");
  await commits(shard, RING);
  const invalid = await call(client, "bad", "messages:send", { channel: "ring", body: 404 });
  expect(invalid).toMatchObject({ ok: false, error: { code: "ValidationError" } });
  const ring = await mutate(client, "3", "ring");
  client.close();
  if (!ring.ok) throw new Error("Missing last commit");
  await evictDurableObject(stub);
  await stub.warm(shard);
  const pin = await runInDurableObject(stub, (i: Shard) => {
    const { driver: db, instance } = source(i);
    const meta = (key: string) => String(db.exec("SELECT v FROM _ember_rt_meta WHERE k = ?", key).rows[0]!.v);
    return { shard, generation: 1, activation: crypto.randomUUID(), sealer: instance, schema: meta("schema_version"),
      epoch: meta("epoch"), version: ring.version, dedup: 2, previous: true, ringRows: 1 };
  });

  const route = { ...binding, shard };
  const who = (mid: string) => ({ identity: "anon", clientId, mid: JSON.stringify(mid), token: route.token });
  const ordinary = await runInDurableObject(stub, (i: Shard, state) => {
    const old = source(i), db = old.driver;
    const before = [db.rowsWritten, db.guardRows.rowsWritten];
    expect(db.exec("SELECT mid FROM _ember_dedup_1").rows).toEqual([{ mid: who("1").mid }]);
    expect(db.exec("SELECT mid FROM _ember_dedup_2").rows).toEqual([{ mid: who("2").mid }]);
    const entries = db.exec("SELECT dedup FROM _ember_changes WHERE dedup IS NOT NULL").rows;
    expect(entries).toHaveLength(1);
    expect(JSON.parse(String(entries[0]!.dedup))).toEqual([
      ["anon", clientId, who("3").mid, expect.any(String)],
      ["anon", clientId, who("bad").mid, expect.any(String), 1],
    ]);
    const read = (mid: string) => old.dedupLookup("anon", clientId, mid);
    expect(read("1")).toBeNull(); // Numeric mid 1 differs from string mid "1".
    expect(old.dedupLookup("anon", "other", who("1").mid)).toBeNull();
    expect(old.dedupLookup("other", clientId, who("3").mid)).toBeNull();
    const results = ["1", "2", "3", "4", "bad"].map(mid => read(who(mid).mid));
    expect([db.rowsWritten, db.guardRows.rowsWritten]).toEqual(before);
    sealRangeTurn(db, state.id.name, pin, old.instance, [], Date.now());
    expect(() => readSealedRange(db, state.id.name, pin, source(i).instance, route, who("4"))).toThrow("Unavailable frozen source");
    return results;
  });
  await evictDurableObject(stub);
  await stub.warm(shard);
  const history = await runInDurableObject(stub, (i: Shard, state) => {
    const db = source(i).driver;
    const before = [db.rowsWritten, db.guardRows.rowsWritten];
    const result = ["1", "2", "3", "4", "bad"].map((mid, index) => {
      const request = who(mid);
      const found = readSealedRange(db, state.id.name, pin, source(i).instance, route, request);
      expect(found).toEqual({ ...rangeRetryKey(route, request), result: ordinary[index], marker: frozenRangeMarker(pin) });
      return found;
    });
    let reads = 0;
    const changing = { ...who("3"), get mid() { return who(++reads === 1 ? "3" : "4").mid; } };
    expect(readSealedRange(db, state.id.name, pin, source(i).instance, route, changing)).toEqual(result[2]);
    expect(() => db.transaction(() => readSealedRange(db, state.id.name, pin, source(i).instance, route, who("4"))))
      .toThrow("Unavailable frozen source");
    expect(() => readSealedRange(db, "chat:other", pin, source(i).instance, route, who("4"))).toThrow("Unavailable frozen source");
    expect(() => readSealedRange(db, state.id.name, { ...pin, activation: crypto.randomUUID() }, source(i).instance, route, who("4")))
      .toThrow("Wrong frozen range source");
    expect([db.rowsWritten, db.guardRows.rowsWritten]).toEqual(before);
    return result;
  });

  const name = rangeOwnerName(route);
  const target = env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(name));
  await runInDurableObject(target, (_i, state) => {
    const db = new DoSqlDriver(state.storage);
    fixture(db, route);
    const unexpected = (): never => { throw new Error("Unexpected placement check or effect"); };
    const turn = (mid: string, prior: RangePrior, execute = false) =>
      directRangeMutation(db, state.id.name, route, who(mid), prior,
        execute ? { local: () => true, apply: () => effect(db) } : { local: unexpected, apply: unexpected }, () => 0);
    const writes = () => [db.rowsWritten, db.guardRows.rowsWritten];
    const before = writes();
    for (const [i, answer] of [previous, current, ring].entries()) {
      const mid = String(i + 1), prior = history[i];
      if (!answer.ok || !prior?.result) throw new Error("Missing pre-upgrade success");
      const { result } = prior;
      expect({ t: "mres", mid, ...JSON.parse(result) }).toEqual(answer);
      expect(turn(mid, prior)).toEqual({ ok: true, value: result });
      expect(turn("4", prior)).toEqual({ ok: true, value: null });
    }
    expect(turn("4", null)).toEqual({ ok: true, value: null });
    expect(writes()).toEqual(before);
    const miss = history[3];
    if (miss?.result !== null) throw new Error("Expected a verified legacy miss");
    const first = turn("4", miss, true);
    expect(first).toEqual({ ok: true, value: '{"version":1}' });
    const committed = writes();
    expect(turn("4", miss)).toEqual(first);
    expect(writes()).toEqual(committed);
    expect(db.exec("SELECT n FROM effects").rows).toEqual([{ n: 1 }]);
  });

  // Route the actual old socket calls through an independent Worker and owner.
  // An id-less call derives its own token, unlike the fixed-token checks above.
  const fn = "messages:send";
  const worker = rangeDispatch(pin, schemaV1, fn, functionsV1.messages.send.args);
  const owner = rangeDispatch({ ...pin }, schemaV1, fn, functionsV1.messages.send.args);
  const router = new RangeRouter(async () => ({ shard, generation: 1, version: 1,
    entries: [{ lo: 0, hi: 65536, owner: 1, epoch: 1 }] }), () => 0);
  const path: string[] = [];
  let executed = 0;
  const invoke = (mid: string, body: string | number) => worker.dispatch(router, {
    shard, generation: 1, fn, identity: "anon", clientId, mid: JSON.stringify(mid),
    args: JSON.stringify({ channel: "ring", body }), time: 0, seed: 0,
  }, async (to, ask, request, reply) => {
    path.push(to);
    return runInDurableObject(target, (_i, state) => {
      const db = new DoSqlDriver(state.storage);
      const result = owner.receive(db, state.id.name, ask, request, reply, {
        local: () => true, apply: () => { executed++; return effect(db); },
      }, () => 0);
      if (mid === "bad") expect([db.rowsWritten, db.guardRows.rowsWritten]).toEqual([0, 0]);
      return result;
    });
  }, async (sourcePin, token, request) => {
    path.push(sourcePin.shard);
    return runInDurableObject(stub, (i: Shard, state) =>
      readSealedRange(source(i).driver, state.id.name, sourcePin, source(i).instance, { shard, generation: 1, token }, request));
  });
  for (const [i, body] of ["previous", "current", "ring"].entries())
    expect(await invoke(String(i + 1), body)).toEqual({ ok: true, value: history[i]!.result });
  expect(executed).toBe(0);
  for (let i = 0; i < 2; i++)
    expect(await invoke("5", "new")).toEqual({ ok: true, value: '{"version":2}' });
  expect(executed).toBe(1);
  expect(path).toEqual(Array(5).fill([shard, name]).flat());
  const rejection = ordinary[4];
  if (!rejection) throw new Error("Missing old validation result");
  expect({ t: "mres", mid: "bad", ...JSON.parse(rejection) }).toEqual(invalid);
  path.length = 0;
  for (let i = 0; i < 2; i++)
    expect(await invoke("bad", 404)).toEqual({ ok: true, value: rejection });
  expect(await invoke("unseen", 404)).toEqual({ ok: true, value: null });
  expect(path).toEqual([shard, name, shard, name, shard]);
  expect(executed).toBe(1);
});

// #225. Seal the old shard under a test-only pause. The warm query
// is a negative control: the boot marker alone cannot stop a live object.
it("preserves the resident answers and refuses the old socket after a sealed restart", async () => {
  const shard = "chat:sealed-history", clientId = "old-phone";
  const stub = shardStub(shard);
  const c = await connect(shard);
  await hello(c, clientId, undefined, ["ack"]);
  const first = await mutate(c, "written", "once");
  if (!first.ok) throw new Error("Missing durable result");
  expect(await call(c, "noop", "misc:noop", {})).toMatchObject({ ok: true, value: null });
  expect(await mutate(c, "failed", "fail")).toMatchObject({ ok: false });
  const { pin, expected } = await runInDurableObject(stub, (i: Shard, state) => {
    const { driver: db, volatile, instance } = i as unknown as {
      instance: string;
      driver: DoSqlDriver;
      volatile: Map<string, [string, string, string, string]>;
    };
    const meta = (key: string) => String(db.exec("SELECT v FROM _ember_rt_meta WHERE k = ?", key).rows[0]!.v);
    const pin = { shard, generation: 1, activation: crypto.randomUUID(), sealer: instance, schema: meta("schema_version"),
      epoch: meta("epoch"), version: first.version, dedup: 1, previous: false, ringRows: 1 };
    const pending = structuredClone([...volatile.values()]);
    expect(pending.map(e => e.slice(0, 3))).toEqual(["noop", "failed"].map(mid => ["anon", clientId, JSON.stringify(mid)]));
    const ring = db.exec("SELECT dedup FROM _ember_changes WHERE dedup IS NOT NULL").rows;
    expect(ring).toHaveLength(1);
    const seal = (entries: string[][], source = pin) => sealRangeTurn(db, state.id.name, source, instance, entries, Date.now());
    expect(() => seal(pending, { ...pin, sealer: crypto.randomUUID() })).toThrow("Unavailable range seal");
    expect(() => seal(pending, { ...pin, version: pin.version + 1 })).toThrow("Inconsistent frozen source");
    expect(() => seal([...pending, pending[0]!])).toThrow("Invalid resident inventory");
    const large = JSON.stringify({ ok: true, value: "x".repeat(16 * 1024), version: 0 });
    expect(() => seal([["anon", clientId, "4", large]])).toThrow("Invalid resident inventory");
    expect(() => seal([["anon", clientId, "4", "null"]])).toThrow("Invalid frozen response");
    expect(() => seal([["anon", clientId, JSON.stringify("written"), pending[0]![3]]])).toThrow("Resident result in ring");
    expect(() => db.transaction(() => seal(pending))).toThrow("Unavailable range seal");
    expect(db.exec("SELECT mid FROM _ember_dedup_1").rows).toEqual([]);
    seal([...volatile.values()]);
    expect(() => confirmSealedRange(db, state.id.name, pin, instance)).toThrow("Unavailable frozen source");
    expect(() => seal([])).toThrow("Inconsistent frozen source");
    expect([...volatile.values()]).toEqual(pending);
    const rows = pending.map(([identity, client_id, mid, result]) => ({ identity, client_id, mid, result }));
    rows.sort((a, b) => a.mid < b.mid ? -1 : a.mid > b.mid ? 1 : 0);
    return { pin, expected: { marker: frozenRangeMarker(pin), ring, rows } };
  });
  const query = () => api("query", { fn: "messages:list", args: { channel: "ring" }, shard });
  expect((await query()).body.value).toHaveLength(1);
  const refused = { ok: false, error: { code: "RuntimeSchemaTooNew" } };
  const observers = new Set<string>();
  for (let boot = 0; boot < 2; boot++) {
    await evictDurableObject(stub);
    c.send({ t: "ack", mids: ["written", "noop", "failed"] });
    expect(await mutate(c, "late-" + boot, "late")).toMatchObject(refused);
    // A raw socket even gets a terminal refusal for a lost reply. A real
    // upgrade must hold reconnects until the compatibility proxy can replay.
    expect(await mutate(c, "written", "once")).toMatchObject(refused);
    expect((await query()).body).toMatchObject(refused);
    const { snapshot, receipt } = await runInDurableObject(stub, (i: Shard, state) => {
      const { driver: db, instance } = i as unknown as { driver: DoSqlDriver; instance: string };
      const before = [db.rowsWritten, db.guardRows.rowsWritten];
      const confirm = (source = pin, id = instance) => confirmSealedRange(db, state.id.name, source, id);
      expect(() => confirm(pin, pin.sealer)).toThrow("Unavailable frozen source");
      expect(() => confirm({ ...pin, sealer: crypto.randomUUID() })).toThrow("Wrong frozen range source");
      expect(() => confirm({ ...pin, activation: crypto.randomUUID() })).toThrow("Wrong frozen range source");
      const receipt = confirm();
      expect(receipt).toEqual({ marker: expected.marker, observer: instance });
      expect(confirm()).toEqual(receipt);
      for (const row of expected.rows)
        expect(readSealedRange(db, state.id.name, pin, instance, { ...binding, shard },
          { identity: row.identity, clientId, mid: row.mid }).result).toBe(row.result);
      expect([db.rowsWritten, db.guardRows.rowsWritten]).toEqual(before);
      const sql = state.storage.sql;
      return { receipt, snapshot: {
        marker: sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'range:frozen'").one().v,
        ring: sql.exec("SELECT dedup FROM _ember_changes WHERE dedup IS NOT NULL").toArray(),
        rows: sql.exec("SELECT identity, client_id, mid, result FROM _ember_dedup_1 ORDER BY mid").toArray(),
      } };
    });
    expect(verifyRangeRestart(pin, receipt)).toBe(true);
    observers.add(receipt.observer);
    expect(snapshot).toEqual(expected);
  }
  expect(observers.size).toBe(2);
  c.close();
});
