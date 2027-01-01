// What the simulated Cloudflare promises to an object, which no scenario would notice missing.
import { describe, expect, test } from "vitest";
import { programOf } from "../src/isolate.ts";
import { Platform, Socket } from "../src/platform.ts";
import { Disk } from "../src/storage.ts";
import { World } from "../src/world.ts";

describe("storage", () => {
  test("a semicolon in a directory key cannot turn a SELECT into a script (seed 0)", () => {
    const d = new Disk();
    try {
      d.exec("CREATE TABLE t(k); INSERT INTO t VALUES ('range:entry:0'); INSERT INTO t VALUES ('z')");
      d.flush();
      expect(d.exec("SELECT k FROM t WHERE k < 'range:entry;' ORDER BY k").toArray()).toEqual([{ k: "range:entry:0" }]);
      expect(d.dirty).toBe(false);
    } finally {
      d.close();
    }
  });
  test("a crash loses what was not flushed, and only that", () => {
    const d = new Disk();
    d.exec("CREATE TABLE t(x)");
    d.exec("INSERT INTO t VALUES (1)");
    d.flush();
    d.exec("INSERT INTO t VALUES (2)");
    expect(d.dirty).toBe(true);
    d.lose();
    expect(d.exec("SELECT x FROM t").toArray()).toEqual([{ x: 1 }]);
    d.close();
  });
  test("a transaction that throws is undone, the turn's other writes are not", () => {
    const d = new Disk();
    d.exec("CREATE TABLE t(x)");
    d.exec("INSERT INTO t VALUES (1)");
    expect(() =>
      d.transactionSync(() => {
        d.exec("INSERT INTO t VALUES (2)");
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(d.exec("SELECT x FROM t").toArray()).toEqual([{ x: 1 }]);
    d.close();
  });
});

/** A small object, in place of the runtime. */
const code = `
  const { DurableObject } = require("cloudflare:workers");
  exports.Shard = class extends DurableObject {
    constructor(ctx, env) { super(ctx, env); this.seen = 0; this.sql = ctx.storage.sql; this.sql.exec("CREATE TABLE IF NOT EXISTS t(x)"); }
    async add(x) { this.sql.exec("INSERT INTO t VALUES (?)", x); return ++this.seen; }
    async all() { return [this.seen, this.sql.exec("SELECT x FROM t").toArray().map((r) => r.x)]; }
    async due(at) { await this.ctx.storage.setAlarm(at); }
    async alarm({ retryCount }) { this.sql.exec("INSERT INTO t VALUES (?)", "alarm " + retryCount); }
  };
`;
function platform(flushMs: number, seed = 1) {
  const world = new World(seed);
  const p = new Platform({ world, program: programOf(code), weather: { hopMs: 0, flushMs, alarmLateMs: 0, flushFails: 0, skewMs: 0, startMs: 0 }, boot: () => ({ fetch: () => Promise.reject(new Error("no Worker")) }) });
  const shard = (p.envFor({ alive: true, out: (send) => send() }).SHARD as { get(id: { name: string }): Record<string, (...a: unknown[]) => Promise<unknown>> }).get({ name: "one" });
  const wait = async <T>(what: Promise<T>): Promise<T | Error> => {
    let out: { v: T | Error } | undefined;
    what.then((v) => (out = { v }), (e: Error) => (out = { v: e }));
    await world.run(() => !!out, 100_000);
    return out!.v;
  };
  const object = p.object("one");
  // Boot DDL and the platform's own end-of-turn write can also dirty the disk. Only the handler inserts this row.
  const alarmWritten = (retry: number) =>
    object.disk.dirty && object.disk.exec("SELECT x FROM t WHERE x = ?", "alarm " + retry).toArray().length === 1;
  return { world, object, shard, wait, alarmWritten, close: () => p.close() };
}

describe("an object", () => {
  test("answers once what it wrote is durable: a crash before that is an error, and nothing was written", async () => {
    const { world, object, shard, wait, close } = platform(1000);
    expect(await wait(shard.add!(1))).toBe(1);
    const lost = shard.add!(2);
    await world.run(() => object.disk.dirty, 100_000);
    object.crash("test");
    expect(await wait(lost)).toBeInstanceOf(Error);
    expect(await wait(shard.all!())).toEqual([0, [1]]);
    close();
  });
  test("an eviction takes its memory, not its storage, and only when it is idle", async () => {
    const { world, object, shard, wait, close } = platform(1000);
    void shard.add!(1);
    await world.run(() => object.disk.dirty, 100_000);
    expect(object.evict()).toBe(false);
    await world.run(() => !object.disk.dirty, 100_000);
    expect(object.evict()).toBe(true);
    expect(await wait(shard.all!())).toEqual([0, [1]]);
    close();
  });
  test("an alarm whose turn is lost comes again", async () => {
    const { world, object, shard, wait, alarmWritten, close } = platform(1000);
    await wait(shard.due!(world.now + 5000));
    expect(await world.run(() => alarmWritten(0), 100_000)).toBe(true);
    object.crash("test");
    await world.run(() => false, 60_000);
    expect(await wait(shard.all!())).toEqual([0, ["alarm 1"]]);
    close();
  });
});

test("a missing RPC method refuses once, even after a crash", async () => {
  const { world, object, close } = platform(0);
  try {
    const errors: Error[] = [];
    object.call("missing", [], () => { throw new Error("unexpected answer"); }, (e) => errors.push(e));
    await world.run(() => errors.length > 0, 1000);
    object.crash("after refusal");
    expect(errors.map((e) => e.message)).toEqual(['The RPC receiver does not implement the method "missing".']);
  } finally {
    close();
  }
});

test.each([false, true])("a cut socket delivers late frames only until a crash (crash=%s)", async (crash) => {
  const { world, object, close } = platform(0, 2);
  try {
    // This seed sends after 952 ms, cuts at 148 ms, and buffers the frame.
    object.platform.weather.hopMs = 1000;
    const socket = new Socket(object.platform, "cut");
    socket.object = object;
    object.sockets.add(socket);
    const events: string[] = [];
    object.socketMessage = (_, data) => { events.push(data); };
    object.socketClosed = () => { events.push("closed"); };
    socket.up("late");
    socket.cut();
    let buffered = false;
    world.after(952, "frame buffered", () => (buffered = true));
    await world.run(() => buffered, 1000);
    if (crash) object.crash("while cut");
    expect(object.sockets.has(socket)).toBe(!crash);
    await world.run(() => false, 20_000);
    expect(events).toEqual(crash ? [] : ["late", "closed"]);
    expect(world.counts["frame after its client left"] ?? 0).toBe(crash ? 0 : 1);
  } finally {
    close();
  }
});

test("the replay digest distinguishes payloads on the same schedule without tracing", () => {
  const digest = (value: string) => {
    const { world, object, close } = platform(0);
    try {
      new Socket(object.platform, "ws").up(value);
      return world.digest;
    } finally {
      close();
    }
  };
  expect(digest("left")).not.toBe(digest("lost"));
});

test.each([false, true])("restarts preserve a single alarm delivery (lost turn=%s)", async (lost) => {
  const { world, object, shard, wait, alarmWritten, close } = platform(1000);
  try {
    await wait(shard.due!(world.now + 5000));
    if (lost) expect(await world.run(() => alarmWritten(0), 100_000)).toBe(true);
    expect(world.counts.alarm ?? 0).toBe(lost ? 1 : 0);
    object.crash(lost ? "alarm lost" : "before alarm");
    // Neither the original deadline nor a retry should pass during the unrelated restarts.
    for (let i = 0; i < 3; i++) {
      expect(await wait(shard.all!())).toEqual([0, []]);
      expect(world.counts["alarm again"] ?? 0).toBe(0);
      expect(world.counts.alarm ?? 0).toBe(lost ? 1 : 0);
      object.crash("unrelated restart");
    }
    await world.run(() => false, 60_000);
    expect(world.counts.alarm).toBe(1);
    expect(world.counts["alarm again"] ?? 0).toBe(lost ? 1 : 0);
    expect(await wait(shard.all!())).toEqual([0, [lost ? "alarm 1" : "alarm 0"]]);
  } finally {
    close();
  }
});

test("a lost alarm exhausts its six retries", async () => {
  const { world, object, shard, wait, alarmWritten, close } = platform(1000);
  try {
    await wait(shard.due!(world.now + 5000));
    for (let retry = 0; retry <= 6; retry++) {
      expect(await world.run(() => alarmWritten(retry), Infinity), `alarm ${retry} did not write`).toBe(true);
      expect(world.counts.alarm).toBe(1);
      expect(world.counts["alarm again"] ?? 0).toBe(retry);
      object.crash("alarm lost");
      expect(object.disk.exec("SELECT x FROM t").toArray()).toEqual([]);
    }
    await world.run(() => false, Infinity);
    expect(world.counts["alarm again"]).toBe(6);
    expect(world.broken).toEqual([]);
  } finally {
    close();
  }
});
