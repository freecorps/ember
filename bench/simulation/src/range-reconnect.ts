// A separate network and event queue keep this upgrade out of the ordinary
// history. Only the reconnecting socket has a test proxy.
import { isDeepStrictEqual as equal } from "node:util";
import { Device } from "./device.ts";
import { Platform, Socket, type DurableObjectSim } from "./platform.ts";
import type { RangeRuntime } from "./ranges.ts";
import type { Programs } from "./scenario.ts";
import { Disk } from "./storage.ts";
import { World } from "./world.ts";

export type ReconnectFault = "terminal" | "substitute" | "write";
const shard = "t:upgrade";
const activation = "00000000-0000-4000-8000-000000000001";
const limit = 60_000; // Virtual time, including reconnect backoff.
type Source = { instance: string; driver: InstanceType<RangeRuntime["DoSqlDriver"]> };
type Answer = { t: "mres"; mid: string; ok: true; value: unknown; version: number };

function source(object: DurableObjectSim) {
  if (!object.instance) throw new Error("missing shard instance");
  return object.instance.shard as unknown as Source;
}

async function freeze(world: World, object: DurableObjectSim, rt: RangeRuntime, version: number) {
  const first = source(object);
  const meta = (key: string) => String(object.disk.exec("SELECT v FROM _ember_rt_meta WHERE k = ?", key).one().v);
  const pin = { shard, generation: 1, activation, sealer: first.instance, schema: meta("schema_version"),
    epoch: meta("epoch"), version, dedup: 1, previous: false, ringRows: 1 };
  rt.sealRangeTurn(first.driver, object.name, pin, first.instance, [], world.now);
  if (!object.disk.dirty || !await world.run(() => !object.disk.dirty, limit)) throw new Error("seal never flushed");
  // A flush clears dirty. SQLite keeps both counters across the simulated
  // restart and alarm rearming does not count as a SQL write.
  const changes = () => object.disk.exec("SELECT total_changes() AS n, schema_version FROM pragma_schema_version").one();
  const sealed = changes();
  object.crash("restart after seal");
  let warm = false;
  object.call("warm", [shard], () => { warm = true; }, error => world.broken.push(String(error)));
  if (!await world.run(() => warm, limit)) throw new Error("no stopped boot");
  const stopped = source(object);
  const receipt = rt.confirmSealedRange(stopped.driver, object.name, pin, stopped.instance);
  if (!rt.verifyRangeRestart(pin, receipt)) throw new Error("unconfirmed restart");
  return { pin, stopped, unchanged: () => equal(changes(), sealed) };
}

export async function checkReconnect(parent: World, programs: Programs): Promise<string | null> {
  const world = new World(parent.seed, parent.trace);
  let rt: RangeRuntime | undefined;
  const platform = new Platform({
    world, program: programs.runtime,
    weather: { hopMs: 20, flushMs: 10, alarmLateMs: 0, flushFails: 0, skewMs: 0, startMs: 10 },
    boot(exports) {
      rt ??= exports.ranges;
      return exports.worker({ changeLogVersions: 5 });
    },
  });
  const disk = new Disk();
  let proxy: (() => Socket) | undefined;
  let lost: Answer | undefined;
  const restored: unknown[] = [];
  const device = new Device(world, {
    async fetch(request) {
      if (new URL(request.url).searchParams.get("shard") !== shard) throw new Error("wrong logical shard");
      if (proxy) return Object.assign(new Response(null), { webSocket: proxy() });
      const response = await platform.fetch(request);
      const socket = (response as Response & { webSocket: Socket }).webSocket;
      const down = socket.down.bind(socket);
      socket.down = data => {
        if (!data.includes('"mres"')) return down(data);
        const frames = JSON.parse(data);
        lost = [frames].flat().find(frame => frame.t === "mres");
        world.note("lost before delivery " + data);
      };
      return response;
    },
  }, programs.client, "phone", 0, (args, result) => restored.push({ args, result }));

  try {
    const args = { op: world.seed, steps: [{ f: "append", k: "r0", v: world.seed }, { f: "read", k: "r0" }] };
    const value = [null, [world.seed]];
    device.start();
    const { client, ref } = device.app!;
    const unexpected = (): never => { throw new Error("executed restored call"); };
    const answered = () => world.broken.push("answered on the original socket");
    void client.mutation(ref("app:txn"), args, { shard }).then(answered, answered);
    if (!await world.run(() => !!lost, limit) || !lost?.ok || !equal(lost.value, value) || !rt)
      throw new Error("missing committed answer");
    const object = platform.objects.get(shard)!;
    const mid = lost.mid;
    const pending = () => equal(device.pendingMids(), [mid]);
    const effect = () => equal(object.disk.exec("SELECT v FROM rows").toArray(), [{ v: world.seed }]) &&
      object.disk.exec("SELECT count(*) AS n FROM receipts").one().n === 1;
    if (object.disk.dirty || !effect() || !pending()) throw new Error("missing durable call");
    const ring = object.disk.exec("SELECT dedup FROM _ember_changes WHERE dedup IS NOT NULL").one();
    const [[identity, originalClient, encodedMid]] = JSON.parse(String(ring.dedup));
    if (identity !== "anon" || encodedMid !== JSON.stringify(mid)) throw new Error("wrong original identity");
    world.afterTurn.push(() => {
      if (!restored.length && !pending()) world.broken.push("retired unanswered mid");
    });
    device.kill();
    const { pin, stopped, unchanged } = await freeze(world, object, rt, lost.version);
    if (programs.reconnectFault === "write") {
      // An accidental metadata rewrite, durable before any request arrives.
      object.disk.exec("UPDATE _ember_rt_meta SET v = v WHERE k = 'epoch'");
      if (!await world.run(() => !object.disk.dirty, limit)) throw new Error("metadata write did not flush");
    }
    const worker = rt.txnActivation(pin), owner = rt.txnActivation({ ...pin });
    const binding = { shard, generation: 1, version: 1, lo: 0, hi: 65536, owner: 1, epoch: 1 };
    const router = new rt.RangeRouter(async () => ({ shard, generation: 1, version: 1, entries: [binding] }), () => world.now);
    const db = new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
    disk.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
    disk.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)", JSON.stringify({ ...binding, state: "serving" }));
    rt.stageRangeOutcomes(db, world.now);
    disk.flush();
    const { readSealedRange } = rt;
    let opens = 0, lookups = 0, sends = 0;
    proxy = () => {
      const socket = new Socket(platform, "proxy");
      const attempt = ++opens;
      let clientId: string | undefined;
      const receive = async (data: string) => {
        for (const frame of [JSON.parse(data)].flat()) {
          if (frame.t === "hello") {
            if (frame.clientId !== originalClient) throw new Error("changed client id");
            clientId = frame.clientId;
            socket.down(JSON.stringify({ t: "ready", shard, version: 0, epoch: activation, features: ["ack"] }));
            continue;
          }
          if (frame.t !== "mut" || !clientId || frame.mid !== mid || frame.fn !== "app:txn" || !equal(frame.args, args))
            throw new Error("changed restored invocation");
          if (!pending() || restored.length) throw new Error("settled during uncertainty");
          const answer = await worker.dispatch(router, { shard, generation: 1, identity: "anon", fn: frame.fn,
            clientId, mid: JSON.stringify(frame.mid), args: JSON.stringify(frame.args), time: world.now, seed: world.seed },
            async (name, route, request, prior) => {
              sends++;
              return owner.receive(db, name, route, request, prior, { local: unexpected, apply: unexpected }, () => world.now);
            }, async (sourcePin, token, request) => {
              lookups++;
              if (attempt === 1) return null;
              return readSealedRange(stopped.driver, object.name, sourcePin, stopped.instance, { ...binding, token }, request);
            });
          if (attempt === 1) {
            if (!answer.ok || answer.value !== null || sends) throw new Error("forwarded without history");
            if (programs.reconnectFault === "terminal")
              socket.down(JSON.stringify({ t: "mres", mid, ok: false, error: { code: "Unavailable", message: "unknown" } }));
            socket.closeDown(1006);
          } else {
            if (!answer.ok || !answer.value) throw new Error("missing replay");
            const reply = { t: "mres", mid: frame.mid, ...JSON.parse(answer.value) };
            if (!equal(reply, lost)) throw new Error("changed committed answer");
            if (programs.reconnectFault === "substitute") reply.value = [];
            socket.down(JSON.stringify(reply));
          }
        }
      };
      socket.up = data => {
        world.note("proxy received " + data);
        void receive(data).catch(error => world.broken.push(String(error)));
      };
      return socket;
    };

    device.start();
    const done = await world.run(() => !!restored.length || !!world.broken.length, limit);
    if (world.broken.length) throw new Error(world.broken.join("\n"));
    if (restored.length && !sends) throw new Error("settled during uncertainty");
    if (!done || opens !== 2 || lookups !== 2 || sends !== 1) throw new Error("incomplete reconnect");
    if (!equal(restored, [{ args, result: { ok: true, value } }])) throw new Error("wrong restored result");
    if (!unchanged()) throw new Error("source SQL changed after seal");
    if (device.pendingMids().length || disk.dirty || !effect())
      throw new Error("replay changed storage or left a pending mid");
    parent.count("range socket replay");
    return null;
  } catch (error) {
    return "reconnect: " + (error as Error).message;
  } finally {
    parent.note("range reconnect digest " + world.digest);
    if (parent.trace) parent.log.push(...world.log);
    device.kill();
    platform.close();
    disk.close();
  }
}
