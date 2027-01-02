// Real guarded patches, internal test transport. The application is not exposed over HTTP.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { frozenRangeMarker, rangeRetryKey, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, seededRandom, v,
  type FrozenReply, type GenericId, type RangeRoute } from "@freecorps/ember-server";
import { groupToken } from "../../server/src/groups.ts";
import { rootRangeEngine } from "../../server/src/range-storage.ts";
import { rangeDispatch, type RangeInvocation } from "../src/range-dispatch.ts";
import { stageRangeOutcomes } from "../src/range-outcomes.ts";
import { rangeOwnerName, RangeRouter } from "../src/ranges.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { stringify } from "../src/wire.ts";

const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
  notes: defineTable({ org: v.string(), n: v.int64() }).shard("org", "org"),
} });
const patch = mutationGeneric({
  args: { id: v.id("notes"), delta: v.int64(), other: v.optional(v.id("notes")) },
  handler: ({ db }, { id, delta, other }) => {
    const n = (db.get(id)!.n as bigint) + delta;
    db.patch(id, { n });
    if (other) db.get(other);
    return { id, n };
  },
});
const fn = "notes:patch";
const worker = rangeDispatch("fresh", schema, fn, patch.args);
const receiver = rangeDispatch("fresh", schema, fn, patch.args);
const time = 1_800_000_000_000;
const now = () => time;
const shard = "org:dispatch";
const generation = 1;
const identity = { shard, generation, fn, mid: "1", clientId: "tab", identity: "user", time, seed: 42 };
const unexpected = (): never => { throw new Error("Unexpected dispatch or execution"); };
function inside<T>(name: string, run: (db: DoSqlDriver, own: string | undefined) => T) {
  const stub = env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(name));
  return runInDurableObject(stub, (_i, s) => run(new DoSqlDriver(s.storage), s.id.name));
}

it("validates the entire input before loading a map", async () => {
  let loads = 0;
  const router = new RangeRouter(async () => { loads++; return unexpected(); }, now);
  for (const args of ["{}", '{"delta":2}', "broken"])
    await expect(worker.dispatch(router, { ...identity, args }, unexpected)).rejects.toThrow();
  const args = stringify({ id: "wrong", delta: 2n });
  await expect(worker.dispatch(router, { ...identity, args, fn: "other" }, unexpected)).rejects.toThrow("Invalid range invocation");
  expect(loads).toBe(0);
});

it("starts an id-less invocation at its stable home and stops if a refresh changes generation", async () => {
  const shape = mutationGeneric({ args: {}, handler: () => null }).args;
  const insert = rangeDispatch("fresh", schema, "notes:add", shape);
  const request = { ...identity, shard: "org:a", fn: "notes:add", args: "{}", identity: "person", clientId: "web", mid: "42" };
  const entries = [{ lo: 0, hi: 65536, epoch: 1, owner: 1 }];
  let loads = 0;
  const router = new RangeRouter(async () => ({ shard: request.shard, generation: ++loads, version: 1, entries }), now);
  const sends: number[] = [];
  await expect(insert.dispatch(router, request, async (_name, route) => {
    sends.push(route.token);
    return { ok: false, code: "WrongRange" };
  })).rejects.toThrow("Range invocation changed during routing");
  expect(loads).toBe(2);
  expect(sends).toEqual([29164]); // Pinned home in docs/design/ranges.md.
});

it("keeps a private activation and refuses lost or substituted history before routing", async () => {
  const pin = { shard, generation, activation: "00000000-0000-4000-8000-000000000001",
    sealer: "00000000-0000-4000-8000-000000000003",
    epoch: "00000000-0000-4000-8000-000000000002", schema: "a".repeat(64), version: 1, dedup: 1, previous: false, ringRows: 0 };
  const insert = rangeDispatch(pin, schema, "notes:add", mutationGeneric({ args: {}, handler: () => null }).args);
  const router = new RangeRouter(unexpected, now);
  const request = { ...identity, fn: "notes:add", args: "{}" };
  const no = { ok: true, value: null };
  for (const args of ["[]", "null", '{"$bytes":"AA=="}', "42"])
    await expect(insert.dispatch(router, { ...request, args }, unexpected, unexpected))
      .rejects.toThrow("Invalid range mutation arguments");
  pin.activation = pin.epoch;
  expect(await insert.dispatch(router, request, unexpected)).toEqual(no);
  expect(await insert.dispatch(router, { ...request, generation: 2 }, unexpected, unexpected)).toEqual(no);
  await expect(insert.dispatch(router, request, unexpected, async () => {
    throw new Error("Lost lookup");
  })).rejects.toThrow("Lost lookup");
  expect(await insert.dispatch(router, request, unexpected, async (source, token, op) => {
    expect(source.activation).not.toBe(pin.activation);
    return { ...rangeRetryKey({ ...source, token }, op), marker: frozenRangeMarker(pin), result: null };
  })).toEqual(no);
});

it("preserves the original patch across an epoch refusal, lost reply and later edits on four owners", async () => {
  let version = 1;
  const entries = Array.from({ length: 4 }, (_, i) => ({ lo: i * 16384, hi: (i + 1) * 16384, owner: i + 1, epoch: 1 }));
  const names = entries.map(e => rangeOwnerName({ shard, generation, owner: e.owner }));
  const ids: GenericId<"notes">[] = [];
  const bind = (db: DoSqlDriver, i: number) => db.exec("INSERT OR REPLACE INTO _ember_rt_meta VALUES ('range:binding', ?)",
    JSON.stringify({ shard, generation, ...entries[i], state: "serving" }));
  for (const [i, name] of names.entries()) {
    ids.push(await inside(name, db => {
      const engine = rootRangeEngine({ driver: db, schema, now, random: seededRandom(i + 1) }, shard, "create", { ...entries[i]!, draws: 256 });
      db.transaction(() => {
        db.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
        bind(db, i);
        stageRangeOutcomes(db, time);
      });
      return engine.runMutation(mutationGeneric({ handler: ctx => ctx.db.insert("notes", { org: "dispatch", n: 0n }) })).value as GenericId<"notes">;
    }));
  }
  const path: string[] = [];
  const router = new RangeRouter(async () => {
    path.push("map");
    return { shard, generation, version, entries };
  }, now);
  let executions = 0;
  const send = (name: string, route: RangeRoute, request: RangeInvocation, history: "fresh" | FrozenReply, replay = false) => {
    path.push(name);
    return inside(name, (db, own) => {
      const writes = db.rowsWritten;
      const reply = receiver.receive(db, own, route, request, history, {
        local: replay ? unexpected : point => point?.table === "notes" && groupToken(point.id) === route.token,
        apply: replay ? unexpected : (args, op) => {
          executions++;
          const engine = rootRangeEngine({ driver: db, schema, now: () => op.time, random: seededRandom(op.seed) },
            op.shard, "open", { ...route, draws: 256 });
          return stringify(engine.runMutation(patch, args).value);
        },
      }, now);
      if (!reply.ok || replay) expect(db.rowsWritten).toBe(writes);
      return reply;
    });
  };
  for (const [i, id] of ids.entries()) {
    const name = names[i]!;
    const original = { ...identity, mid: String(i), args: stringify({ id, delta: 2n }) };
    const first = { ok: true, value: stringify({ id, n: 2n }) };
    if (i === 2) {
      version++;
      entries[i]!.epoch++;
      await inside(name, db => db.transaction(() => { bind(db, i); }));
    }
    const mutable = { ...original };
    const lost = worker.dispatch(router, mutable, async (target, route, request, history) => {
      expect(request).toEqual(original);
      const answer = await send(target, route, request, history);
      if (!answer.ok) return answer;
      expect(answer).toEqual(first);
      throw new Error("Lost committed reply");
    });
    mutable.args = "{}";
    mutable.mid = "replacement";
    await expect(lost).rejects.toThrow("Lost committed reply");
    expect(path.splice(0)).toEqual(i === 0 ? ["map", name] : i === 2 ? [name, "map", name] : [name]);
    expect(await worker.dispatch(router, { ...original, mid: "next" + i }, send))
      .toEqual({ ok: true, value: stringify({ id, n: 4n }) });
    expect(await worker.dispatch(router, original, (n, route, request, history) => send(n, route, request, history, true))).toEqual(first);
    expect(path.splice(0)).toEqual([name, name]);
  }
  expect(executions).toBe(8);
  const id = ids[0]!, name = names[0]!;
  const args = stringify({ id, delta: 3n, other: ids[1]! });
  await expect(worker.dispatch(router, { ...identity, args, mid: "abort" }, send)).rejects.toThrow("nonlocal id");
  expect(path).toEqual([name]);
  await inside(name, (db, own) => {
    const engine = rootRangeEngine({ driver: db, schema, now }, shard, "open", { ...entries[0]!, draws: 256 });
    expect(engine.runQuery(queryGeneric({ handler: ctx => ctx.db.get(id)!.n })).value).toBe(4n);
    const route = { shard, generation, version, ...entries[0]!, token: groupToken(id) };
    const call = (ask: RangeRoute, request: RangeInvocation) =>
      receiver.receive(db, own, ask, request, "fresh", { local: unexpected, apply: unexpected }, unexpected);
    const no = { ok: true, value: null };
    const request = { ...identity, args, mid: "unseen" };
    const before = db.rowsWritten;
    expect(receiver.receive(db, own, route, request, null, { local: unexpected, apply: unexpected }, now)).toEqual(no);
    expect(db.rowsWritten).toBe(before);
    expect(call(route, { ...request, generation: 2 })).toEqual(no);
    expect(call(route, { ...request, shard: "org:other" })).toEqual(no);
    expect(() => call(route, { ...request, args: "{}" })).toThrow("Invalid range mutation arguments");
    expect(call({ ...route, token: route.token ^ 1 }, request)).toEqual(no);
  });
});
