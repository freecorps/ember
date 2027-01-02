// Real guarded patches and queries, internal test transport. The application is not exposed over HTTP.
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { frozenRangeMarker, rangeRetryKey, fromAuth, makeIdMicros, defineApp, defineSchema, defineShard, defineTable, mutationGeneric, mutationHome, queryGeneric, seededRandom, v,
  type FrozenReply, type GenericId, type Identity, type RangeRoute, type SchemaDefinition } from "@freecorps/ember-server";
import { groupToken } from "../../server/src/groups.ts";
import { initialLocator } from "../../server/src/range-ids.ts";
import { rootRangeEngine } from "../../server/src/range-storage.ts";
import { rangeDispatch, type RangeInvocation } from "../src/range-dispatch.ts";
import { inspectRangeDeployment, rangeBoot } from "../src/range-object.ts";
import { fixedRangeRpc, type RangeDelivery } from "../src/range-rpc.ts";
import { rangeStaticMutations, type PublishedMutation } from "../src/range-mutation.ts";
import { rangeMutationPlan } from "../src/range-placement.ts";
import { rangeRootQuery, type RangeQueryRequest } from "../src/range-query.ts";
import { stageRangeOutcomes } from "../src/range-outcomes.ts";
import { rangeDirectoryName, rangeOwnerName, RangeRouter } from "../src/ranges.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { parse, stringify } from "../src/wire.ts";
import { evicted } from "./helpers.ts";
import { checkPreflight } from "./range-preflight.ts";
import { fixedMap, restartApp } from "./range-reboot-app.ts";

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

it("handles origin preflight before authentication and keeps unsupported routes private", async () => {
  const { app, map, now } = restartApp();
  const origin = "https://page.test", other = "https://other.test";
  let checks = 0;
  const setup = (listed: boolean) => fixedRangeRpc({ ...app, ...(listed && { app: defineApp({ origins: [origin] }) }) },
    map, "v1", { queries: ["messages:get"], mutations: ["messages:edit"] }, {
      verifier: { async verify(token) {
        checks++;
        if (token === "down") throw new Error("verifier offline");
        return null;
      } },
      async admit() { throw new Error("unexpected admission"); },
    }, now).worker(() => { throw new Error("unexpected lookup"); });
  const worker = setup(true);
  const send = (path: string, page = origin, method = "OPTIONS", target = worker) =>
    target.fetch(new Request("https://app.test" + path, {
      method, headers: method === "OPTIONS"
        ? { origin: page, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" }
        : { origin: page, authorization: "Bearer refused" },
      ...(method === "POST" && { body: stringify({ fn: "messages:get" }) }),
    }), { SHARD: env.SHARD }, createExecutionContext());
  for (const path of ["/api/query", "/api/query/batch", "/api/mutation/messages%3Aedit"]) {
    const preflight = await send(path);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
    expect(preflight.headers.has("access-control-allow-credentials")).toBe(false);
    const unlisted = await send(path, other);
    expect(unlisted.status).toBe(204);
    expect(unlisted.headers.get("vary")).toBe("Origin");
    expect(unlisted.headers.has("access-control-allow-origin")).toBe(false);
  }
  for (const path of ["/api/action", "/api/_ember/info", "/api/queryx", "/api/mutation/", "/api/auth/session"]) {
    const missing = await send(path);
    expect(missing.status).toBe(404);
    expect(missing.headers.has("access-control-allow-origin")).toBe(false);
  }
  const off = await send("/api/query", origin, "OPTIONS", setup(false));
  expect(off.status).toBe(405);
  expect(off.headers.has("vary")).toBe(false);
  const batch = await send("/api/query/batch", origin, "POST");
  expect(batch.status).toBe(404);
  expect(batch.headers.get("access-control-allow-origin")).toBe(origin);
  expect(checks).toBe(0);
  for (const page of [origin, other]) {
    const refused = await send("/api/query", page, "POST");
    expect(refused.status).toBe(401);
    expect(refused.headers.get("access-control-allow-origin")).toBe(page === origin ? page : null);
    expect(refused.headers.get("vary")).toBe("Origin");
    expect(refused.headers.has("access-control-allow-credentials")).toBe(false);
  }
  expect(checks).toBe(2);
  const unavailable = await worker.fetch(new Request("https://app.test/api/mutation/messages%3Aedit", {
    method: "POST", headers: { origin, authorization: "Bearer down", "x-ember-shard": map.shard }, body: "{}",
  }), { SHARD: env.SHARD }, createExecutionContext());
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("access-control-allow-origin")).toBe(origin);
  expect(unavailable.headers.get("access-control-expose-headers")).toBe("retry-after");
  expect(unavailable.headers.get("retry-after")).toBe("1");
  expect(unavailable.headers.get("cache-control")).toBe("no-store");
  expect(checks).toBe(3);
  expect(worker.metrics()).toMatchObject({ query: { calls: 0 }, mutation: { calls: 0 } });
});

it("runs the app's message mutations through a directory and four bound owners, including replay after deletion", async () => {
  const { deployment, app, map, channel, time, now } = restartApp();
  const { shard, generation, entries, version } = map;
  const box = (name: string) => env.RESTART_BOX.get(env.RESTART_BOX.idFromName(name));
  const worker = () => deployment.boundWorker({ SHARD: env.SHARD }, env.RESTART_BOX);
  const directory = rangeDirectoryName(shard);
  const actor = "reader", clientId = "tab";
  const send = (mid: string, seed: number) => ({ shard, generation, clientId, time, seed, fn: "messages:send", mid,
    args: stringify({ channel, body: "original" }) });

  // Probe both roles before seeding. Neither cold lookup may initialize its store.
  await expect(worker().mutation(send("empty", 1), actor)).rejects.toThrow("Missing range directory");
  for (const entry of [undefined, ...entries]) {
    const name = entry ? rangeOwnerName({ shard, generation, owner: entry.owner }) : directory;
    await runInDurableObject(box(name), (_, state) => {
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master").toArray()).toEqual([]);
      const driver = new DoSqlDriver(state.storage);
      const head = { shard, generation, staticStamp: deployment.stamp };
      if (entry) {
        const engine = rootRangeEngine({ ...app, driver, now }, shard, "create", { ...entry, draws: 256 });
        // The original GROUP BY still runs on ordinary shards (rowdiff.test.ts).
        // Exercise the SQL refusal here, before an id-less query could be rejected by point routing.
        expect(() => engine.runQuery("messages:perChannel", { min: 2 })).toThrow(
          expect.objectContaining({ code: "SplitSql", data: { operation: "ctx.db.sql" } }));
        stageRangeOutcomes(driver, time);
      }
      driver.transaction(() => {
        driver.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
        const put = (key: string, value: object) => driver.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", key, JSON.stringify(value));
        if (entry) put("range:binding", { ...head, ...entry, state: "serving" });
        else {
          put("range:head", { ...head, version });
          entries.forEach((e, i) => put("range:entry:" + String(i).padStart(5, "0"), e));
        }
      });
    });
    if (!entry) expect(await worker().mutation(send("empty", 1), actor)).toEqual({ ok: false, code: "WrongRange" });
  }

  const inspect = () => inspectRangeDeployment([deployment], env.RESTART_BOX);
  await evicted(box(directory));
  expect(await inspect()).toBe(5);
  const client = worker();
  const http = worker();
  const sent = [];
  const mids = Array.from({ length: 256 }, (_, i) => String(i));
  for (const { lo, hi, owner } of entries) {
    const inRange = (token: number) => lo <= token && token < hi;
    const mid = mids.find(m => inRange(mutationHome(shard, actor, clientId, m)));
    if (mid === undefined) throw new Error("No message routed to owner " + owner);
    const call = { shard, generation, clientId, time, seed: owner };
    const request = send(mid, owner);
    const post = () => client.mutation(request, actor);
    const first = await post();
    if (!first.ok || !first.value) throw new Error("Expected the new message id");
    const id = parse(first.value);
    if (typeof id !== "string") throw new Error("Invalid message id");
    expect(inRange(groupToken(id))).toBe(true);
    const body = "edited on " + owner;
    const query = { shard, generation, time, fn: "messages:get", args: stringify({ id }) };
    const read = () => client.query(query, actor);
    expect(await client.mutation({ ...call, fn: "messages:edit", mid: "edit" + mid, args: stringify({ id, body }) }, actor))
      .toEqual({ ok: true, value: "null" });
    expect(await read()).toEqual({ ok: true, value: stringify(body) });
    const postQuery = () => http.fetch(new Request("https://app.test/api/query", {
      method: "POST", headers: { authorization: "Bearer " + actor },
      body: stringify({ shard, fn: query.fn, args: { id } }),
    }), { SHARD: env.SHARD }, createExecutionContext());
    expect(await (await postQuery()).json()).toEqual({ ok: true, value: body });
    const name = rangeOwnerName({ shard, generation, owner });
    const rows = () => runInDurableObject(box(name), (_, state) =>
      state.storage.sql.exec("SELECT _id, _token, channel, body, author FROM messages").toArray());
    expect(await rows()).toEqual([{ _id: id, _token: groupToken(id), channel, body, author: actor }]);
    const edited = body + " over HTTP";
    const response = await http.fetch(new Request("https://app.test/api/mutation/messages%3Aedit", {
      method: "POST", headers: { authorization: "Bearer " + actor, "x-ember-shard": shard },
      body: stringify({ id, body: edited }),
    }), { SHARD: env.SHARD }, createExecutionContext());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, value: null });
    expect(await rows()).toEqual([{ _id: id, _token: groupToken(id), channel, body: edited, author: actor }]);
    expect(await client.mutation({ ...call, fn: "messages:remove", mid: "remove" + mid, args: stringify({ id }) }, actor))
      .toEqual({ ok: true, value: "null" });
    const before = await box(name).instanceId();
    await evicted(box(name));
    expect(await post()).toEqual(first);
    expect(await box(name).instanceId()).not.toBe(before);
    expect(await read()).toEqual({ ok: true, value: "null" });
    expect(await (await postQuery()).json()).toEqual({ ok: true, value: null });
    expect(await rows()).toEqual([]);
    sent.push({ name, query, request, first });
  }
  expect(client.metrics().mutation).toMatchObject({ loads: 1, hits: 15, ownerCalls: 16, lastRanges: 4 });
  expect(client.metrics().query).toMatchObject({ loads: 0, hits: 8, ownerCalls: 8 });
  expect(http.metrics().mutation).toMatchObject({ calls: 4, loads: 0, hits: 4, ownerCalls: 4, refreshes: 0 });
  expect(http.metrics().query).toMatchObject({ loads: 1, hits: 7, ownerCalls: 8, lastRanges: 4 });

  const before = await box(directory).instanceId();
  await evicted(box(directory));
  const cold = worker();
  for (const { request, first, query } of sent) {
    expect(await cold.mutation(request, actor)).toEqual(first);
    expect(await cold.query(query, actor)).toEqual({ ok: true, value: "null" });
  }
  expect(await box(directory).instanceId()).not.toBe(before);
  expect(cold.metrics().mutation).toMatchObject({ loads: 1, hits: 3, ownerCalls: 4, lastRanges: 4 });
  expect(cold.metrics().query).toMatchObject({ loads: 0, hits: 4, ownerCalls: 4 });

  expect(await inspect()).toBe(5);
  // Check retained stores after eviction. A version-only change is invisible to the installation stamp.
  for (const target of deployment.targets()) {
    const key = typeof target === "string" ? directory : rangeOwnerName(target);
    await runInDurableObject(box(key), (_, state) => {
      checkPreflight(state, env.RESTART_BOX, deployment, target);
      if (typeof target !== "string") {
        expect(() => deployment.preflight(state, env.NO_SYNC_BOX, target)).toThrow("Wrong range object identity");
        return;
      }
      const db = new DoSqlDriver(state.storage);
      db.transaction(() => db.exec("UPDATE _ember_rt_meta SET v = json_set(v, '$.version', ?) WHERE k = 'range:head'", version + 1));
      checkPreflight(state, env.RESTART_BOX, deployment, target, "Stale fixed range directory");
    });
  }
  await expect(inspect()).rejects.toThrow("Stale fixed range directory");
  expect(await worker().query(sent[0]!.query, actor)).toEqual({ ok: true, value: "null" });

  // Reboot with a different durable installation. Even a retained answer needs the original stamp.
  const { name, query, request } = sent[0]!;
  for (const target of [name, directory]) {
    const key = target === name ? "range:binding" : "range:head";
    const stamp = "0".repeat(64);
    await runInDurableObject(box(target), (_, state) => {
      const db = new DoSqlDriver(state.storage);
      db.transaction(() => db.exec("UPDATE _ember_rt_meta SET v = json_set(v, '$.staticStamp', ?) WHERE k = ?", stamp, key));
      const role = target === name ? { shard, generation, owner: entries[0]!.owner } : shard;
      checkPreflight(state, env.RESTART_BOX, deployment, role,
        target === name ? "Wrong fixed range installation" : "Wrong fixed directory installation");
    });
    await evicted(box(target));
    if (target === name) {
      await expect(cold.mutation(request, actor)).rejects.toThrow("Wrong fixed range installation");
      await expect(cold.query(query, actor)).rejects.toThrow("Wrong fixed range installation");
    } else {
      await expect(worker().query(query, actor)).rejects.toThrow("Wrong fixed directory installation");
    }
    const stored = await runInDurableObject(box(target), (_, { storage }) =>
      storage.sql.exec("SELECT json_extract(v, '$.staticStamp') AS stamp FROM _ember_rt_meta WHERE k = ?", key).one());
    expect(stored.stamp).toBe(stamp);
  }
});

it("uses the installed generation and repeats admission on a fixed owner", async () => {
  const map = { ...fixedMap("renewed"), generation: 7 };
  const add = mutationGeneric({ args: {}, handler: unexpected });
  const calls: string[] = [];
  const app = { schema, functions: { "notes:add": add }, app: defineApp({ admitShard: (_, request) => {
    calls.push("app:" + request.shard);
    return request.ip !== null;
  } }) };
  const install = (admit: () => Promise<boolean>) => fixedRangeRpc(app, map, "v1",
    { queries: [], mutations: ["notes:add"] }, { verifier: { async verify(subject) { return { subject }; } }, admit }, now);
  const owner = install(async () => { calls.push("owner"); return false; });
  const client = install(async () => { calls.push("worker"); return true; }).worker(name => ({
    async publishedMap(expected) {
      expect(expected.publication).toBe(owner.stamp);
      calls.push("directory");
      return map;
    },
    async publishedCall(call) {
      expect(call.route.generation).toBe(7);
      expect(name).toBe(rangeOwnerName(call.route));
      return inside(name, (db, own) => owner.object(db, own).publishedCall(call));
    },
  }));
  const op = { shard: map.shard, generation: 7, fn: "notes:add", args: "{}", time, seed: 7, mid: "7", clientId: "client" };
  await expect(client.mutation({ ...op, generation: 1 }, "user")).rejects.toThrow("Wrong fixed range scope");
  expect(calls).toEqual([]);
  const http = { request: new Request("https://app.test/api/mutation"), env: { SHARD: env.SHARD }, ctx: createExecutionContext() };
  await expect(client.mutation(op, "user", http)).rejects.toMatchObject({ code: "shard_refused" });
  expect(calls).toEqual(["worker", "app:" + map.shard]);
  http.request.headers.set("cf-connecting-ip", "192.0.2.4");
  await expect(client.mutation(op, "user", http)).rejects.toThrow("Range call denied");
  await expect(client.mutation(op, "user", http)).rejects.toThrow("Range call denied");
  expect(calls.slice(2)).toEqual(["worker", "app:" + map.shard, "directory", "owner", "worker", "app:" + map.shard, "owner"]);
});

async function fixture(org: string, staticStamp?: string, groups?: SchemaDefinition, map = fixedMap(org)) {
  const { shard, generation, entries } = map;
  const names = entries.map(e => rangeOwnerName({ shard, generation, owner: e.owner }));
  const ids: GenericId<"notes">[] = [];
  const bind = (db: DoSqlDriver, i: number) => db.exec("INSERT OR REPLACE INTO _ember_rt_meta VALUES ('range:binding', ?)",
    JSON.stringify({ shard, generation, ...entries[i], state: "serving", staticStamp }));
  for (const [i, name] of names.entries()) {
    ids.push(await inside(name, db => {
      const engine = rootRangeEngine({ driver: db, schema: groups ?? schema, now, random: seededRandom(i + 1) },
        shard, "create", { ...entries[i]!, draws: 256, ...(groups && { groups: true }) });
      db.transaction(() => {
        db.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
        bind(db, i);
        stageRangeOutcomes(db, time);
      });
      return engine.runMutation(mutationGeneric({ handler: ctx => ctx.db.insert("notes", { org, n: 0n }) })).value as GenericId<"notes">;
    }));
  }
  return { shard, entries, names, ids, bind };
}

it("pins fresh HTTP calls and direct replays to independent four-owner installations", async () => {
  const first = fixedMap("east"), second = { ...fixedMap("west"), generation: 7 };
  second.entries.forEach(e => { e.owner = 5 - e.owner; });
  const get = queryGeneric({ args: { id: v.id("notes") }, shard: { org: fromAuth("org") },
    handler: ({ db }, { id }) => db.get(id)!.n });
  let verifications = 0;
  const install = (maps: Parameters<typeof fixedRangeRpc>[1]) =>
    fixedRangeRpc({ schema, functions: { notes: { patch, get } } }, maps, "v1",
      { queries: ["notes:get"], mutations: [fn] }, {
        verifier: { async verify(org) { verifications++; return { subject: "user", claims: { org } }; } },
        async admit() { return true; },
      }, now);
  expect(() => install([])).toThrow("Empty fixed");
  expect(() => install([first, { ...first, generation: 9 }])).toThrow("Duplicate fixed");
  const inventory = [first, second];
  const installed = install(inventory);
  expect(() => installed.stamp).toThrow("one fixed tenant");
  expect(() => [...installed.targets()]).toThrow("one fixed tenant");
  inventory.pop();
  const east = install(first), west = install(second);
  const boot = rangeBoot(installed.installations);
  const roles = installed.installations();
  expect(roles.flatMap(role => [...role.targets()])).toEqual([...east.targets(), ...west.targets()]);
  for (const [i, single] of [east, west].entries()) {
    expect(roles[i]!.inspection("probe")).toBe(single.inspection("probe"));
  }
  const a = await fixture("east", east.stamp, undefined, first);
  const b = await fixture("west", west.stamp, undefined, second);
  expect(a.ids).toEqual(b.ids);
  const loads: string[] = [], calls: string[] = [];
  const receive = (name: string, call: RangeDelivery) =>
    runInDurableObject(env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(name)), (_, state) =>
      boot(state, env.NO_SYNC_BOX).publishedCall(call));
  const client = installed.worker((name, target) => {
    const shard = typeof target === "string" ? target : target.shard;
    const [map, peer] = shard === first.shard ? [first, east] : [second, west];
    return {
      async publishedMap(expected) {
        expect(name).toBe(rangeDirectoryName(shard));
        expect(expected.publication).toBe(peer.stamp);
        loads.push(name);
        return map;
      },
      async publishedCall(call) {
        calls.push(name);
        return receive(name, call);
      },
    };
  });
  const post = async (org: string, kind: string, body: object) => client.fetch(new Request("https://app.test/api/" + kind,
    { method: "POST", headers: { authorization: "Bearer " + org }, body: stringify(body) }),
    { SHARD: env.SHARD }, createExecutionContext());
  const id = a.ids[0]!;
  const read = { fn: "notes:get", args: { id } };
  const op = { fn, clientId: "tab", mid: "same", seed: 3, time, args: stringify({ id, delta: 1n }) };
  const direct = { ...op, shard: second.shard, generation: 7 };
  const context = { request: new Request("https://app.test/api/mutation"), env: { SHARD: env.SHARD }, ctx: createExecutionContext() };
  await expect(client.mutation({ ...direct, generation: 1 }, "west", context)).rejects.toThrow("Wrong fixed range scope");
  for (const shard of [second.shard, "org:missing"]) {
    const wrong = await post("east", "query", { ...read, shard });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: { code: "WrongShard" } });
  }
  const unknown = await post("missing", "query", read);
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({ error: { code: "bad_shard" } });
  expect(loads).toEqual([]);
  expect(calls).toEqual([]);

  // The other tenant is valid in the shared registry but not on this object.
  const before = verifications;
  const crossed = installed.worker(() => ({
    async publishedMap() { return second; },
    publishedCall: call => receive(a.names[0]!, call),
  }));
  await expect(crossed.mutation(direct, "west")).rejects.toThrow("Wrong range receiver");
  await expect(crossed.query({ ...direct, fn: read.fn, args: stringify(read.args) }, "west"))
    .rejects.toThrow("Wrong range receiver");

  expect(verifications - before).toBe(2); // Only the two Worker checks.

  // Same caller, document and replay key. Different durable outcomes.
  const edit = await post("west", "mutation", { fn, shard: second.shard, args: { id, delta: 4n } });
  expect(parse(await edit.text())).toEqual({ ok: true, value: { id, n: 4n } });
  const write = () => Promise.all([client.mutation({ ...op, shard: first.shard, generation: 1 }, "east"),
    client.mutation(direct, "west")]);
  const expected = [1n, 5n].map(n => ({ ok: true, value: stringify({ id, n }) }));
  expect(await write()).toEqual(expected);
  expect(await write()).toEqual(expected);
  for (const [org, n] of [["east", 1n], ["west", 5n]] as const)
    expect(parse(await (await post(org, "query", read)).text())).toEqual({ ok: true, value: n });
  expect(loads).toEqual([rangeDirectoryName(second.shard), rangeDirectoryName(first.shard)]);
  expect(calls.sort()).toEqual([...Array(3).fill(a.names[0]), ...Array(4).fill(b.names[0])].sort());
  expect(client.metrics()).toMatchObject({ query: { hits: 2, ownerCalls: 2 }, mutation: { loads: 2, hits: 3, ownerCalls: 5 } });
});

it("refuses a second header or binding hidden behind a matching first row", async () => {
  const org = "duplicate-meta", map = fixedMap(org);
  const candidate = fixedRangeRpc({ schema, functions: {} }, map, "v1", { queries: [], mutations: [] },
    { verifier: { verify: unexpected }, admit: unexpected }, now);
  const { names, shard } = await fixture(org, candidate.stamp);
  for (const target of [shard, { shard, generation, owner: map.entries[0]!.owner }]) {
    const directory = typeof target === "string";
    const name = directory ? rangeDirectoryName(shard) : names[0]!;
    const stub = env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(name));
    await runInDurableObject(stub, (_, state) => {
      const db = new DoSqlDriver(state.storage);
      db.transaction(() => {
        if (!directory) db.exec("ALTER TABLE _ember_rt_meta RENAME TO original");
        db.exec("CREATE TABLE _ember_rt_meta (k TEXT, v TEXT NOT NULL) STRICT");
        if (directory) {
          db.exec("INSERT INTO _ember_rt_meta VALUES ('range:head', ?)",
            JSON.stringify({ shard, generation, version: map.version, staticStamp: candidate.stamp }));
          map.entries.forEach((e, i) =>
            db.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", "range:entry:" + String(i).padStart(5, "0"), JSON.stringify(e)));
          db.exec("INSERT INTO _ember_rt_meta SELECT k, json_set(v, '$.version', 2) FROM _ember_rt_meta WHERE k = 'range:head'");
        } else {
          db.exec("INSERT INTO _ember_rt_meta SELECT k, v FROM original");
          db.exec("INSERT INTO _ember_rt_meta SELECT k, json_set(v, '$.state', 'fenced') FROM original");
          db.exec("DROP TABLE original");
        }
      });
      checkPreflight(state, env.NO_SYNC_BOX, candidate, target, "Invalid fixed range metadata");
    });
  }
});

it("routes fixed groups by the child's original locator and checks placement only on a fresh call", async () => {
  const org = "fixed-groups", actor = "reader";
  const grouped = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
    notes: defineTable({ org: v.string(), n: v.int64() }).shard("org", "org"),
    replies: defineTable({ org: v.string(), note: v.id("notes") }).shard("org", "org").within("notes", "note"),
  } });
  const child = { id: v.id("replies") };
  const app = { schema: grouped, functions: {
    "replies:add": mutationGeneric({ args: { note: v.id("notes") }, handler: ({ db }, { note }) => {
      const id = db.insert("replies", { org, note });
      db.delete(note);
      return id;
    } }),
    "replies:pair": queryGeneric({ args: { ...child, note: v.id("notes") }, handler: ({ db }, { id, note }) => {
      const row = db.get(id);
      try { return db.get(note); } catch { return row; }
    } }),
    "replies:read": queryGeneric({ args: child, handler: ({ db }, { id }) => db.get(id)?.note ?? null }),
    "replies:attach": mutationGeneric({ args: { ...child, note: v.optional(v.id("notes")) },
      handler: ({ db }, { id, note }) => {
        const next = note ?? db.insert("notes", { org, n: 1n });
        db.patch(id, { note: next });
        return next;
      } }),
    // Neither handler looks up its argument. Admission must check the proof itself.
    "replies:probe": queryGeneric({ args: child, handler: unexpected }),
    "replies:touch": mutationGeneric({ args: child, handler: unexpected }),
  } };
  const allowed = { queries: ["replies:read", "replies:probe", "replies:pair"], mutations: ["replies:add", "replies:attach", "replies:touch"] };
  const auth = { verifier: { async verify(subject: string) { return { subject }; } }, async admit() { return true; } };
  const install = () => fixedRangeRpc(app, fixedMap(org), "v1", allowed, auth, now, "groups");
  expect(() => fixedRangeRpc(app, fixedMap(org), "v1", allowed, auth, now)).toThrow("Expected fixed root tables");
  const owner = install();
  const { entries, names, ids, bind, shard } = await fixture(org, owner.stamp, grouped);
  let version = 1;
  const path: string[] = [];
  const client = install().worker(name => ({
    async publishedMap(expected) {
      expect(expected.publication).toBe(owner.stamp);
      path.push(name);
      return { shard, generation, version, entries };
    },
    async publishedCall(call) {
      path.push(name);
      expect(call.route.token).toBe(groupToken(ids[call.route.owner - 1]!));
      return inside(name, (db, own) => owner.object(db, own).publishedCall(call));
    },
  }));
  const base = { shard, generation, time };
  const write = (fn: string, mid: string, args: object) =>
    client.mutation({ ...base, fn, mid, args: stringify(args), seed: 42, clientId: "tab" }, actor);
  const read = (id: string, fn = "replies:read") => client.query({ ...base, fn, args: stringify({ id }) }, actor);
  const children: string[] = [];
  for (const [i, note] of ids.entries()) {
    const made = await write("replies:add", String(i), { note });
    if (!made.ok || !made.value) throw new Error("Expected a generated reply");
    const id: string = JSON.parse(made.value);
    expect(initialLocator(id, "child")).toBe(groupToken(note));
    expect(await read(id)).toEqual({ ok: true, value: stringify(note) });
    children.push(id);
  }
  expect(client.metrics().mutation).toMatchObject({ loads: 1, hits: 3, ownerCalls: 4, lastRanges: 4 });
  expect(client.metrics().query).toMatchObject({ loads: 0, hits: 4, ownerCalls: 4 });
  path.length = 0;

  const inspect = (i: number, error?: string) => {
    const stub = env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(names[i]!));
    return runInDurableObject(stub, (_, state) =>
      checkPreflight(state, env.NO_SYNC_BOX, owner, { shard, generation, owner: entries[i]!.owner }, error));
  };
  for (const i of entries.keys()) await inspect(i);
  const id = children[0]!, name = names[0]!;
  await expect(client.query({ ...base, fn: "replies:pair", args: stringify({ id, note: ids[1] }) }, actor))
    .rejects.toMatchObject({ code: "RangeCoordinatorRequired", data: { operation: "nonlocal id" } });
  expect(path.splice(0)).toEqual([name]);
  await expect(write("replies:attach", "remote", { id, note: ids[1] })).rejects.toMatchObject({
    message: expect.stringContaining("nonlocal id"), code: "RangeCoordinatorRequired", data: { operation: "nonlocal id" },
  });
  expect(await read(id)).toEqual({ ok: true, value: stringify(ids[0]) });
  expect(path.splice(0)).toEqual([name, name]);
  const refusedPost = await client.fetch(new Request("https://app.test/api/mutation", {
    method: "POST", headers: { authorization: "Bearer " + actor },
    body: stringify({ fn: "replies:attach", shard, args: { id, note: ids[1] } }),
  }), { SHARD: env.SHARD }, createExecutionContext());
  expect(refusedPost.status).toBe(400);
  expect(refusedPost.headers.has("retry-after")).toBe(false);
  expect(await refusedPost.json()).toEqual({ ok: false, error: {
    code: "RangeCoordinatorRequired", message: "Static range refused nonlocal id", data: { operation: "nonlocal id" },
  } });
  expect(await read(id)).toEqual({ ok: true, value: stringify(ids[0]) });
  expect(path.splice(0)).toEqual([name, name]);
  const attach = () => write("replies:attach", "local", { id });
  const moved = await attach();
  if (!moved.ok || !moved.value) throw new Error("Expected a new local parent");
  const assigned = groupToken(JSON.parse(moved.value));
  expect(assigned).not.toBe(initialLocator(id, "child"));
  expect(await read(id)).toEqual(moved);
  expect(path.splice(0)).toEqual([name, name]);

  entries[0]!.epoch++;
  version++;
  await inside(name, db => db.transaction(() => { bind(db, 0); }));
  await inspect(0, "Wrong fixed range owner");
  expect(await attach()).toEqual(moved);
  expect(path.splice(0)).toEqual([name, rangeDirectoryName(shard), name]);
  await inside(name, db => db.transaction(() => {
    expect(db.exec("SELECT assigned, deleted FROM _ember_range_forwards WHERE id = ?", id).rows)
      .toEqual([{ assigned, deleted: 0 }]);
    db.exec("UPDATE _ember_range_forwards SET deleted = 1 WHERE id = ?", id);
  }));
  const refused = async (reason: string) => {
    await expect(read(id, "replies:probe")).rejects.toThrow(reason);
    await expect(write("replies:touch", "fresh", { id })).rejects.toThrow(reason);
    expect(await attach()).toEqual(moved);
    expect(path.splice(0)).toEqual([name, name, name]);
  };
  await refused("Inconsistent initial child placement");
  // A consistent tombstone still cannot prove absence outside the admitted interval.
  await inside(name, db => db.transaction(() => {
    db.exec("DELETE FROM replies WHERE _id = ?", id);
    db.exec("UPDATE _ember_range_forwards SET assigned = ? WHERE id = ?", entries[0]!.hi, id);
  }));
  await refused("Nonlocal child placement");

  // Independent damage on the other three owners, all with valid stamps and epochs.
  await inside(names[1]!, db => db.transaction(() => {
    db.exec("DROP TABLE _ember_range_forwards");
  }));
  await inspect(1, "Missing or incompatible range storage for _ember_range_forwards");
  await inside(names[2]!, db => db.transaction(() => {
    const marker = "range-groups-v1:" + JSON.stringify([shard, entries[1]!.lo, entries[1]!.hi]);
    db.exec("UPDATE _ember_meta SET value = ? WHERE key = 'storage'", marker);
  }));
  await inspect(2, "Range storage does not match");
  await inside(names[3]!, db => db.transaction(() => {
    const table = db.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_range_results_*' LIMIT 1").rows[0]?.name;
    if (typeof table !== "string" || !/^_ember_range_results_[0-9]+$/.test(table)) throw new Error("Missing results");
    db.exec("DROP TABLE " + table);
  }));
  await inspect(3, "Invalid outcome generations");
});

it("preserves the original patch across an epoch refusal, lost reply and later edits on four owners", async () => {
  let version = 1;
  const { entries, names, ids, bind } = await fixture("dispatch");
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

it("runs registered mutations on four fixed owners and admits retries before returning stored answers", async () => {
  const org = "fixed", map = fixedMap(org);
  const actor = { subject: "user", claims: { org } };
  const add = mutationGeneric({ args: {}, shard: { org: fromAuth("org") },
    handler: ctx => ctx.db.insert("notes", { org, n: 7n }) });
  const config = { schema, functions: { notes: { patch, add } } };
  const sender = rangeStaticMutations(rangeMutationPlan(config), map, now);
  const { entries, names, ids, bind, shard } = await fixture(org, sender.stamp);
  const owner = rangeStaticMutations(rangeMutationPlan(config), { ...map, entries }, now);
  expect(() => sender.bind("notes:missing")).toThrow("public root mutation");
  const writes = sender.bind(fn), receive = owner.bind(fn);
  const path: string[] = [];
  let version = 1;
  const router = new RangeRouter(async () => {
    path.push("map");
    return { shard, generation, version, entries };
  }, now);
  const send = (name: string, route: RangeRoute, request: PublishedMutation) =>
    inside(name, (db, own) => {
      path.push(name);
      return receive.receive(db, own, route, request, actor);
    });
  const op = (id: string, mid: string, other?: string) => ({ shard, generation, fn, time, seed: 42, mid, clientId: "tab",
    args: stringify({ id, delta: 2n, ...(other && { other }) }) });

  for (const [i, id] of ids.entries()) {
    const name = names[i]!, input = op(id, String(i));
    const first = { ok: true, value: stringify({ id, n: 2n }) };
    await expect(writes.dispatch(router, input, actor, async (...args) => {
      expect(await send(...args)).toEqual(first);
      throw new Error("Lost committed answer");
    })).rejects.toThrow("Lost committed answer");
    expect(path.splice(0)).toEqual(i === 0 ? ["map", name] : [name]);
    expect(await writes.dispatch(router, op(id, "next" + i), actor, send)).toEqual({ ok: true, value: stringify({ id, n: 4n }) });
    entries[i]!.epoch++;
    version++;
    await inside(name, db => db.transaction(() => { bind(db, i); }));
    expect(await writes.dispatch(router, input, actor, send)).toEqual(first);
    expect(path.splice(0)).toEqual([name, name, "map", name]);
  }
  const id = ids[0]!;
  await expect(writes.dispatch(router, op(id, "cross", ids[1]), actor, send)).rejects.toThrow("nonlocal id");
  expect(await writes.dispatch(router, op(id, "after"), actor, send)).toEqual({ ok: true, value: stringify({ id, n: 6n }) });

  // Both peers agree after a change elsewhere in the map. The selected
  // owner and token still match, so only the durable stamp can stop replay.
  const swapped = fixedMap(org);
  swapped.entries[1]!.owner = 3;
  swapped.entries[2]!.owner = 2;
  const drift = rangeStaticMutations(rangeMutationPlan(config), swapped, now).bind(fn);
  await expect(drift.dispatch(router, op(id, "0"), actor, (name, route, request) =>
    inside(name, (db, own) => drift.receive(db, own, route, request, actor)))).rejects.toThrow("Wrong fixed range installation");
  await expect(drift.dispatch(router, op(ids[1]!, "1"), actor, unexpected)).rejects.toThrow("Changed fixed range route");

  const insert = sender.bind("notes:add"), create = owner.bind("notes:add");
  const input = { ...op(id, "add"), fn: "notes:add", args: "{}" };
  const run = () => insert.dispatch(router, input, actor, (name, route, request) =>
    inside(name, (db, own) => {
      const answer = create.receive(db, own, route, request, actor);
      if (!answer.ok || !answer.value) throw new Error("Expected a created id");
      const token = groupToken(JSON.parse(answer.value));
      expect(token >= route.lo && token < route.hi).toBe(true);
      return answer;
    }));
  const made = await run();
  expect(await run()).toEqual(made);
  const revoked = { ...actor, claims: { org: "another" } };
  await expect(insert.dispatch(router, input, revoked, (name, route, request) =>
    inside(name, (db, own) => create.receive(db, own, route, request, revoked)))).rejects.toThrow("runs in the shard");
  await expect(insert.dispatch(router, { ...input, generation: 2 }, actor, unexpected)).rejects.toThrow("Wrong fixed range scope");
});

it("runs the original query on each admitted interval, including a missing document", async () => {
  const { entries, names, ids, bind, shard } = await fixture("query");
  let calls = 0;
  const get = queryGeneric({
    args: { id: v.id("notes"), offset: v.int64(), other: v.optional(v.id("notes")) },
    shard: { org: fromAuth("org") },
    handler: (ctx, { id, offset, other }) => {
      calls++;
      const row = ctx.db.get(id);
      if (other) {
        try { ctx.db.get(other); } catch { /* the refusal must survive */ }
      }
      return row ? { id, n: (row.n as bigint) + offset, at: ctx.now } : { gone: id };
    },
  });
  const config = { schema, functions: { notes: { get, patch } } };
  const fn = "notes:get";
  const reader = rangeRootQuery(config, fn), owner = rangeRootQuery(config, fn);
  expect(() => rangeRootQuery(config, "notes:patch")).toThrow("public root query");
  const auth = { subject: "reader", claims: { org: "query" } };
  const input = (id: string) => ({ shard, generation, fn, args: stringify({ id, offset: 3n }), time });
  let version = 1;
  const path: string[] = [];
  const router = new RangeRouter(async () => {
    path.push("map");
    return { shard, generation, version, entries };
  }, now);
  const send = (name: string, route: RangeRoute, request: RangeQueryRequest, verified: Identity = auth) => {
    path.push(name);
    return inside(name, (db, own) => {
      try {
        return owner.receive(db, own, route, request, verified);
      } finally {
        expect([db.rowsWritten, db.guardRows.rowsWritten]).toEqual([0, 0]);
      }
    });
  };
  await expect(reader.dispatch(router, { ...input(ids[0]!), args: stringify({ id: ids[0], offset: 3 }) }, auth, send))
    .rejects.toThrow("native root point");
  expect(path).toEqual([]);
  for (const [i, id] of ids.entries()) {
    const name = names[i]!;
    if (i === 1) {
      entries[i]!.epoch++;
      version++;
      await inside(name, db => db.transaction(() => { bind(db, i); }));
    }
    const mutable = input(id), actor = structuredClone(auth);
    const answer = reader.dispatch(router, mutable, actor, send);
    mutable.args = "{}";
    mutable.time++;
    actor.claims.org = "changed";
    expect(await answer).toEqual({ ok: true, value: stringify({ id, n: 3n, at: time }) });
    expect(path.splice(0)).toEqual(i === 0 ? ["map", name] : i === 1 ? [name, "map", name] : [name]);
  }
  expect(calls).toBe(4);
  const missing = makeIdMicros(schema.manifest.tables.notes!.idPrefix, time * 1000, seededRandom(999));
  expect(await reader.dispatch(router, input(missing), auth, send)).toEqual({ ok: true, value: stringify({ gone: missing }) });
  expect(path.splice(0)).toEqual([names[Math.floor(groupToken(missing) / 16384)]]);
  const denied = { ...auth, claims: { org: "elsewhere" } };
  await expect(reader.dispatch(router, input(missing), denied, (n, route, req) => send(n, route, req, denied)))
    .rejects.toMatchObject({ code: "WrongShard" });
  expect(calls).toBe(5);

  const request = input(ids[0]!);
  await expect(reader.dispatch(router, request, auth, (n, route, req) => send(n, route, req, denied)))
    .rejects.toThrow("Mismatched range query");
  await expect(reader.dispatch(router, request, auth, (n, route, req) => send(n, { ...route, token: route.token ^ 1 }, req)))
    .rejects.toThrow("Mismatched range query");
  for (const changed of [{ shard: "org:other" }, { generation: 2 }]) {
    await expect(reader.dispatch(router, request, auth, (n, route, req) => send(n, route, { ...req, ...changed })))
      .rejects.toThrow("Mismatched range query");
  }
  expect(calls).toBe(5);
  const profile = (a: unknown) => ({ ...auth, claims: { ...auth.claims, a } });
  for (const [a, b] of [[[undefined], [null]], [new Date(1), new Date(2)]]) {
    await expect(reader.dispatch(router, request, profile(a), (n, route, req) => send(n, route, req, profile(b))))
      .rejects.toThrow("Mismatched range query");
  }
  expect(calls).toBe(5);
  const remote = stringify({ id: ids[0], offset: 3n, other: ids[1] });
  await expect(reader.dispatch(router, { ...request, args: remote }, auth, send)).rejects.toThrow("nonlocal id");
  expect(calls).toBe(6);
  let loads = 0, sends = 0;
  const restored = new RangeRouter(async () => ({ shard, generation: ++loads, version, entries }), now);
  await expect(reader.dispatch(restored, request, auth, async () => {
    sends++;
    return { ok: false, code: "WrongRange" };
  })).rejects.toThrow("changed during routing");
  expect([loads, sends]).toEqual([2, 1]);

  for (const unsupported of [new Map(), Array(1)]) {
    await expect(reader.dispatch(router, request, profile(unsupported), unexpected)).rejects.toThrow("Unsupported range identity");
  }
  const actor = profile(new Date(1));
  for (const ms of [1, 2]) {
    actor.claims.a = new Date(ms);
    expect(await reader.dispatch(router, request, actor, (n, route, req) => send(n, route, req, profile(new Date(ms)))))
      .toEqual({ ok: true, value: stringify({ id: ids[0], n: 3n, at: time }) });
  }
  expect(calls).toBe(8);
  // The directory and binding agree, but the existing storage covers the old interval.
  entries[0]!.hi++;
  entries[1]!.lo++;
  entries[0]!.epoch++;
  entries[1]!.epoch++;
  version++;
  await inside(names[0]!, db => db.transaction(() => { bind(db, 0); }));
  await expect(reader.dispatch(router, request, auth, send)).rejects.toThrow("Range storage does not match");
  expect(calls).toBe(8);
});
