// What the simulated Cloudflare promises to an object, which no scenario would notice missing.
import { describe, expect, test } from "vitest";
import { programOf } from "../src/isolate.ts";
import { Platform } from "../src/platform.ts";
import { Disk } from "../src/storage.ts";
import { World } from "../src/world.ts";

describe("storage", () => {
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
function platform(flushMs: number) {
  const world = new World(1);
  const p = new Platform({ world, program: programOf(code), weather: { hopMs: 0, flushMs, alarmLateMs: 0, flushFails: 0, skewMs: 0, startMs: 0 }, boot: () => ({ fetch: () => Promise.reject(new Error("no Worker")) }) });
  const shard = (p.envFor({ alive: true, out: (send) => send() }).SHARD as { get(id: { name: string }): Record<string, (...a: unknown[]) => Promise<unknown>> }).get({ name: "one" });
  const wait = async <T>(what: Promise<T>): Promise<T | Error> => {
    let out: { v: T | Error } | undefined;
    what.then((v) => (out = { v }), (e: Error) => (out = { v: e }));
    await world.run(() => !!out, 100_000);
    return out!.v;
  };
  return { world, object: p.object("one"), shard, wait, close: () => p.close() };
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
    const { world, object, shard, wait, close } = platform(1000);
    await wait(shard.due!(world.now + 5000));
    await world.run(() => object.alarm === null && object.disk.dirty, 100_000);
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
