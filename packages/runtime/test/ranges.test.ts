// Real DO SQLite, with the directory and owner reached through test callbacks. No application RPC.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { type RangeAnswer, rangeMutationTurn, RangeRouter, rangeDirectoryName, rangeOwnerName, readRangeMap, runOnRange } from "../src/ranges.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { isValidShardName } from "../src/shard-name.ts";
import { rangeRetryKey, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type GenericId, type RangeMap, type RangeRoute } from "@freecorps/ember-server";
import { rootRangeEngine } from "../../server/src/range-storage.ts";
import { groupToken } from "../../server/src/groups.ts";

const shard = "org:west:x";
const entries = Array.from({ length: 4 }, (_, i) => ({ lo: i * 16384, hi: (i + 1) * 16384, owner: i + 1, epoch: 1 }));
const map: RangeMap = { shard, generation: 1, version: 1, entries };
const token = 32768;
const route = { shard, generation: 1, version: 1, ...entries[2]!, token };
const binding = { ...entries[2]!, shard, generation: 1, state: "serving" };
const input = JSON.stringify({ identity: "a", mid: "m", time: 14, seed: 47 });
const box = (name: string) => env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(name));
function inside<T>(name: string, fn: (db: DoSqlDriver, own: string | undefined) => T) {
  return runInDurableObject(box(name), (_i, s) => fn(new DoSqlDriver(s.storage), s.id.name));
}
function fixture(db: DoSqlDriver, head: unknown, rows: readonly unknown[] = []) {
  db.transaction(() => {
    db.exec("CREATE TABLE IF NOT EXISTS _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
    db.exec("DELETE FROM _ember_rt_meta");
    if (head) db.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", rows.length ? "range:head" : "range:binding", JSON.stringify(head));
    rows.forEach((entry, i) => db.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", "range:entry:" + String(i).padStart(5, "0"), JSON.stringify(entry)));
  });
}

it("separates logical names from the catalog, directories, generations and owners", () => {
  const names = new Set<string>();
  for (const s of [shard, "org:west", "org:west:1:2", "org:a\0b", 'org:"', "org:🌲"]) {
    names.add(rangeDirectoryName(s));
    for (const generation of [1, 2]) for (const owner of [1, 2]) names.add(rangeOwnerName({ shard: s, generation, owner }));
  }
  expect(names.size).toBe(30);
  for (const name of names) {
    expect(isValidShardName(name)).toBe(false);
    expect(name.startsWith("_dir:")).toBe(false);
  }
  for (const s of ["_dir:root", "_range:x", "auth:user", "global:main", "org:\ud800"]) expect(() => rangeDirectoryName(s)).toThrow();
});

it("reads the complete directory or fails without creating a replacement", async () => {
  await inside(rangeDirectoryName(shard), (db, name) => {
    fixture(db, null);
    const writes = db.rowsWritten;
    expect(() => readRangeMap(db, name, shard)).toThrow(/Missing/);
    expect(db.rowsWritten).toBe(writes);
    fixture(db, { shard, generation: 1, version: 1 }, entries);
    const guardWrites = db.guardRows.rowsWritten;
    expect(readRangeMap(db, name, shard)).toEqual(map);
    expect(db.guardRows.rowsWritten).toBe(guardWrites);
    expect(() => readRangeMap(db, name, "org:other")).toThrow(/Wrong/);
    db.transaction(() => db.exec("DELETE FROM _ember_rt_meta WHERE k = 'range:entry:00001'"));
    expect(() => readRangeMap(db, name, shard)).toThrow(/entry/);
    fixture(db, { shard: "org:other", generation: 1, version: 1 }, entries);
    expect(() => readRangeMap(db, name, shard)).toThrow(/identity/);
  });
});

it("a lookup cannot initialize a missing directory or owner", async () => {
  const logical = "org:no-journal";
  const ask = { ...route, shard: logical };
  await inside(rangeDirectoryName(logical), (db, name) => {
    const writes = db.rowsWritten;
    expect(() => readRangeMap(db, name, logical)).toThrow(/Missing range directory/);
    expect(db.rowsWritten).toBe(writes);
    expect(db.exec("SELECT name FROM sqlite_master WHERE name = '_ember_rt_meta'").rows).toEqual([]);
  });
  await inside(rangeOwnerName(ask), (db, name) => {
    const writes = db.rowsWritten;
    expect(runOnRange(db, name, ask, () => { throw new Error("Unbound handler ran"); }))
      .toEqual({ ok: false, code: "WrongRange" });
    expect(db.rowsWritten).toBe(writes);
    expect(db.exec("SELECT name FROM sqlite_master WHERE name = '_ember_rt_meta'").rows).toEqual([]);
  });
});

it("rejects stale, foreign and fenced calls before any effect, including a dedup lookup", async () => {
  await inside(rangeOwnerName(route), (db, name) => {
    const unexpected = () => { throw new Error("reached the handler"); };
    const wrong = { ok: false, code: "WrongRange" };
    for (const state of ["staging", "fenced", "retired", null]) {
      fixture(db, state && { ...binding, state });
      expect(runOnRange(db, name, route, unexpected)).toEqual(wrong);
    }
    for (const patch of [{ shard: "org:b" }, { generation: 2 }, { owner: 4 }]) {
      fixture(db, { ...binding, ...patch });
      expect(runOnRange(db, name, route, unexpected)).toEqual(wrong);
    }
    fixture(db, binding);
    const writes = db.rowsWritten;
    for (const patch of [{ epoch: 2 }, { generation: 2 }, { owner: 4 }, { shard: "org:b" }, { token: token - 1 }, { hi: token + 1 }])
      expect(runOnRange(db, name, { ...route, ...patch }, unexpected)).toEqual(wrong);
    expect(runOnRange(db, undefined, route, unexpected)).toEqual(wrong);
    expect(db.rowsWritten).toBe(writes);
    expect(() => runOnRange(db, name, route, () => {
      db.exec("DELETE FROM _ember_rt_meta");
      return Promise.resolve();
    })).toThrow(/Promise/);
    expect(runOnRange(db, name, route, () => db.depth)).toEqual({ ok: true, value: 1 });
  });
});

it("routes warm calls directly and refreshes only after an explicit refusal, preserving the operation", async () => {
  const directory = rangeDirectoryName(shard);
  const old = rangeOwnerName(route);
  const next = rangeOwnerName({ ...route, owner: 9 });
  await inside(directory, (db) => fixture(db, { shard, generation: 1, version: 1 }, entries));
  await inside(old, (db) => fixture(db, binding));
  const calls: string[] = [];
  const router = new RangeRouter((name, s) => {
    calls.push(name);
    return inside(name, (db, own) => readRangeMap(db, own, s));
  }, () => 0);
  const send = (name: string, ask: RangeRoute, op: string) => {
    expect(op).toBe(input);
    calls.push(name);
    return inside(name, (db, own) => runOnRange(db, own, ask, () => ask.owner));
  };
  const measured = router.measured();
  const call = () => measured.call(shard, token, input, send);
  expect(await call()).toEqual({ ok: true, value: 3 });
  expect(await call()).toEqual({ ok: true, value: 3 });
  expect(calls.splice(0)).toEqual([directory, old, old]);
  await inside(old, (db) => fixture(db, { ...binding, state: "fenced" }));
  await inside(next, (db) => fixture(db, { ...binding, owner: 9, epoch: 2 }));
  await inside(directory, (db) => fixture(db, { shard, generation: 1, version: 2 },
    entries.map((e) => e.owner === 3 ? { ...e, owner: 9, epoch: 2 } : e)));
  expect(await call()).toEqual({ ok: true, value: 9 });
  expect(calls.splice(0)).toEqual([old, directory, next]);
  expect(await call()).toEqual({ ok: true, value: 9 });
  expect(calls).toEqual([next]);
  expect(measured.snapshot()).toEqual({ calls: 4, loads: 1, joins: 0, hits: 2, refreshes: 1, refreshLoads: 1, lastRanges: 4 });
});

it("stops after a second refusal and never replays a lost answer", async () => {
  let loads = 0, sends = 0;
  const router = new RangeRouter(async () => { loads++; return map; }, () => 0).measured();
  const refuse = async (): Promise<RangeAnswer<never>> => { sends++; return { ok: false, code: "WrongRange" }; };
  expect(await router.call(shard, token, input, refuse)).toEqual({ ok: false, code: "WrongRange" });
  expect([loads, sends]).toEqual([2, 2]);
  await expect(router.call(shard, token, input, async () => { sends++; throw new Error("lost"); })).rejects.toThrow("lost");
  expect([loads, sends]).toEqual([2, 3]);
  expect(await router.call(shard, token, input, async () => ({ ok: true, value: null }))).toEqual({ ok: true, value: null });
  expect(router.snapshot()).toEqual({ calls: 3, loads: 1, joins: 0, hits: 0, refreshes: 1, refreshLoads: 1, lastRanges: 4 });
});

it("does not interpret an application answer as a refusal or fall back when refresh fails", async () => {
  let loads = 0, sends = 0;
  const router = new RangeRouter(async () => {
    if (++loads > 1) throw new Error("directory unavailable");
    return map;
  }, () => 0).measured();
  const app = { ok: false, code: "WrongRange" };
  expect(await router.call(shard, token, input, async () => ({ ok: true, value: app }))).toEqual({ ok: true, value: app });
  const call = () => router.call(shard, token, input, async () => { sends++; return { ok: false, code: "WrongRange" }; });
  await expect(call()).rejects.toThrow("directory unavailable");
  await expect(call()).rejects.toThrow("directory unavailable");
  expect([loads, sends]).toEqual([3, 1]);
  expect(router.snapshot()).toEqual({ calls: 3, loads: 2, joins: 0, hits: 0, refreshes: 1, refreshLoads: 1, lastRanges: 4 });
});

it("charges one shared refresh to its initiator and no hit to either stale caller", async () => {
  let loads = 0;
  const router = new RangeRouter(async () => ({ ...map, version: ++loads }), () => 0);
  const a = router.measured(), b = router.measured();
  await router.call(shard, token, input, async () => ({ ok: true, value: input }));
  const send = async (_name: string, route: RangeRoute): Promise<RangeAnswer<number>> =>
    route.version === 1 ? { ok: false, code: "WrongRange" } : { ok: true, value: route.version };
  const calls = [a, b].map(c => c.call(shard, token, input, send));
  expect(await Promise.all(calls)).toEqual([{ ok: true, value: 2 }, { ok: true, value: 2 }]);
  expect(loads).toBe(2);
  expect(a.snapshot().refreshLoads + b.snapshot().refreshLoads).toBe(1);
  for (const c of [a, b]) expect(c.snapshot()).toMatchObject({ calls: 1, hits: 0, joins: 0, loads: 0, refreshes: 1 });
});

it("refreshes when a stale map reaches a pristine object without even a metadata table", async () => {
  const absent = { ...route, owner: 17 };
  let loads = 0;
  const router = new RangeRouter(async () => ++loads === 1
    ? { ...map, entries: entries.map((e) => e.owner === 3 ? { ...e, owner: absent.owner } : e) }
    : { ...map, version: 2 }, () => 0);
  const owners: number[] = [];
  await inside(rangeOwnerName(route), (db) => fixture(db, binding));
  const result = await router.call(shard, token, input, (name, ask) => {
    owners.push(ask.owner);
    return inside(name, (db, own) => {
      const answer = runOnRange(db, own, ask, () => ask.owner);
      expect(db.rowsWritten).toBe(0);
      return answer;
    });
  });
  expect(result).toEqual({ ok: true, value: 3 });
  expect(owners).toEqual([17, 3]);
  expect(loads).toBe(2);
});

it("propagates stops even on reads, and does not reinterpret a handler's SQL error", async () => {
  const stop = { code: "PartialWrite", message: "stopped after a partial write" };
  await inside(rangeDirectoryName(shard), (db, name) => {
    fixture(db, { shard, generation: 1, version: 1 }, entries);
    db.readOnly = stop;
    expect(() => readRangeMap(db, name, shard)).toThrow(stop.message);
  });
  await inside(rangeOwnerName(route), (db, name) => {
    fixture(db, binding);
    expect(() => runOnRange(db, name, route, () => { throw new Error("no such table: _ember_rt_meta"); })).toThrow(/no such table/);
    db.readOnly = { code: "RuntimeSchemaTooNew", message: "newer runtime" };
    expect(() => runOnRange(db, name, route, () => 1)).toThrow("newer runtime");
  });
});

it("checks the locator after stale read hints and never uses a read hint for a mutation", async () => {
  const router = new RangeRouter(async () => map, () => 0);
  const point = { table: "items", id: "legacy", token };
  const path: number[] = [];
  for (const entry of entries) {
    const local = { ...binding, ...entry };
    await inside(rangeOwnerName(local), db => fixture(db, local));
  }
  let assigned = 0;
  const read = () => router.readPoint<string>(shard, { ...point, candidate: 16384 }, input, (name, ask, sent, source) => {
    path.push(ask.token);
    expect(sent).toBe(input);
    return inside(name, (db, own) => runOnRange(db, own, ask, () => {
      if (ask.token === assigned) return { kind: "found", value: "row" } as const;
      if (source === "locator") return { kind: "forward", token: assigned } as const;
      return { kind: "missing" } as const;
    }));
  });
  expect(await read()).toEqual({ ok: true, value: "row" });
  expect(path.splice(0)).toEqual([16384, token, 0]);
  expect(await read()).toEqual({ ok: true, value: "row" });
  expect(path.splice(0)).toEqual([0]);
  assigned = 65535;
  expect(await read()).toEqual({ ok: true, value: "row" });
  expect(path).toEqual([0, token, 65535]);
  expect(await router.call(shard, token, input, async (_, ask) => ({ ok: true, value: ask.token })))
    .toEqual({ ok: true, value: token });
});

it("four fixed owners serve native gets and patches and refuse a stale epoch before a patch", async () => {
  const tenant = "org:points";
  const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
    notes: defineTable({ org: v.string(), n: v.number() }).shard("org", "org"),
  } });
  const now = () => 1_800_000_000_000;
  const directory = rangeDirectoryName(tenant);
  const owner = (entry: typeof entries[number]) => rangeOwnerName({ shard: tenant, generation: 1, owner: entry.owner });
  const header = { shard: tenant, generation: 1 };
  const publish = (version: number, current: typeof entries) =>
    inside(directory, db => fixture(db, { ...header, version }, current));
  await publish(1, entries);
  const ids: GenericId<"notes">[] = [];
  for (const entry of entries) {
    const id = await inside(owner(entry), db => {
      const e = rootRangeEngine({ driver: db, schema, now, random: () => 0.25 }, tenant, "create", { ...entry, draws: 256 });
      fixture(db, { ...header, ...entry, state: "serving" });
      return e.runMutation(mutationGeneric({ handler: ({ db }) => db.insert("notes", { org: "points", n: 0 }) }), {}).value as GenericId<"notes">;
    });
    expect(groupToken(id)).toBeGreaterThanOrEqual(entry.lo);
    expect(groupToken(id)).toBeLessThan(entry.hi);
    ids.push(id);
  }
  const path: string[] = [];
  const router = new RangeRouter((name, s) => {
    path.push(name);
    return inside(name, (db, own) => readRangeMap(db, own, s));
  }, now);
  const count = [0, 0, 0, 0];
  let admitted = 0;
  const call = async (index: number, patch: boolean) => {
    const id = ids[index]!;
    const request = JSON.stringify({ id, patch });
    const result = await router.call<number>(tenant, groupToken(id), request, (name, ask, op) => {
      path.push(name);
      expect(op).toBe(request);
      return inside(name, (db, own) => runOnRange(db, own, ask, () => {
        admitted++;
        const e = rootRangeEngine({ driver: db, schema, now }, tenant, "open", { ...ask, draws: 256 });
        const read = queryGeneric({ handler: ({ db }) => db.get(id)!.n });
        if (!patch) return Number(e.runQuery(read).value);
        return Number(e.runMutation(mutationGeneric({ handler: ({ db }) => {
          const n = Number(db.get(id)!.n) + 1;
          db.patch(id, { n });
          return n;
        } }), {}).value);
      }));
    });
    if (patch) count[index] = count[index]! + 1;
    expect(result).toEqual({ ok: true, value: count[index] });
  };
  for (let i = 0; i < 200; i++) {
    const index = Math.floor(i / 2) % 4;
    const name = owner(entries[index]!);
    if (i === 97) {
      const current = entries.map((entry, j) => j === index ? { ...entry, epoch: 2 } : entry);
      await inside(name, db => fixture(db, { ...header, ...current[index], state: "serving" }));
      await publish(2, current);
    }
    await call(index, i % 2 === 1);
    expect(path.splice(0)).toEqual(i === 0 ? [directory, name] : i === 97 ? [name, directory, name] : [name]);
  }
  for (let i = 0; i < 4; i++) await call(i, false);
  expect(admitted).toBe(204);
  expect(count).toEqual([25, 25, 25, 25]);
});

it("rolls a real patch back on a missing outcome and replays its committed bytes before placement", async () => {
  const tenant = "org:retry";
  const entry = entries[1]!;
  const name = rangeOwnerName({ shard: tenant, generation: 1, owner: entry.owner });
  const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
    notes: defineTable({ org: v.string(), n: v.number() }).shard("org", "org"),
  } });
  const now = () => 1_800_000_000_000;
  const engine = (driver: DoSqlDriver, mode: "create" | "open") =>
    rootRangeEngine({ driver, schema, now, random: () => 0.25 }, tenant, mode, { ...entry, draws: 256 });
  const id = await inside(name, db => {
    const e = engine(db, "create");
    fixture(db, { ...entry, shard: tenant, generation: 1, state: "serving" });
    db.transaction(() => db.exec("CREATE TABLE outcomes (k TEXT PRIMARY KEY, token INTEGER, result TEXT) STRICT"));
    return e.runMutation(mutationGeneric({ handler: ({ db }) => db.insert("notes", { org: "retry", n: 0 }) }), {}).value as GenericId<"notes">;
  });
  const ask = { ...entry, generation: 1, shard: tenant, token: groupToken(id), version: 1 };
  const who = { identity: "ann", clientId: "device", mid: "1", token: ask.token };
  const k = rangeRetryKey(ask, who);
  const read = () => inside(name, db => engine(db, "open").runQuery(queryGeneric({ handler: ({ db }) => db.get(id)!.n })).value);
  const call = (step: "abort" | "commit" | "retry" | "stale" | "wrong-token") => inside(name, (db, own) => {
    const writes = db.rowsWritten;
    const result = rangeMutationTurn(db, own, step === "stale" ? { ...ask, epoch: 2 } : ask,
      step === "wrong-token" ? { ...who, token: who.token ^ 1 } : who, { ...k, result: null }, {
        load(key) {
          if (step === "stale" || step === "wrong-token") throw new Error("Lookup before admission");
          const row = db.exec("SELECT token, result FROM outcomes WHERE k = ?", key).rows[0];
          return row ? { key, token: Number(row.token), result: String(row.result) } : null;
        },
        local() {
          if (step === "retry") throw new Error("Followed a forward before replay");
          return true;
        },
        apply() {
          const { value } = engine(db, "open").runMutation(mutationGeneric({ handler: ({ db }) => {
            const n = Number(db.get(id)!.n) + 1;
            db.patch(id, { n });
            return n;
          } }), {});
          return JSON.stringify({ value, version: 17 });
        },
        insert({ key, token, result }) {
          db.exec("INSERT INTO outcomes VALUES (?, ?, ?)", key, token, result);
          return step !== "abort";
        },
      });
    if (step !== "commit") expect(db.rowsWritten).toBe(writes);
    return result;
  });
  await expect(call("abort")).rejects.toThrow("Missing range mutation outcome");
  expect(await read()).toBe(0);
  await call("commit"); // The client never gets the answer.
  expect(await call("stale")).toEqual({ ok: false, code: "WrongRange" });
  expect(await call("wrong-token")).toEqual({ ok: true, value: null });
  expect(await call("retry")).toEqual({ ok: true, value: '{"value":1,"version":17}' });
  expect(await read()).toBe(1);
});
