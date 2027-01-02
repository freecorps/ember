// Local fixture only. No public routes, deployment bindings or singleton namespaces.
import { DurableObject } from "cloudflare:workers";
import { createEngine, defineApp, defineSchema, defineShard, defineTable, fromAuth, makeIdMicros, mutationGeneric, queryGeneric,
  seededRandom, v, type Engine, type GenericId, type RangeEntry, type RangeRoute } from "@freecorps/ember-server";
import { groupToken } from "../../../packages/server/src/groups.ts";
import { rootRangeEngine } from "../../../packages/server/src/range-storage.ts";
import { RangeRouter, rangeDirectoryName, rangeOwnerName, readRangeMap, runOnRange } from "../../../packages/runtime/src/ranges.ts";
import { DoSqlDriver } from "../../../packages/runtime/src/sql-driver.ts";
import { rangeDispatch, type RangeInvocation } from "../../../packages/runtime/src/range-dispatch.ts";
import { fixedRangeRpc, type RangeDelivery, type RangePeer } from "../../../packages/runtime/src/range-rpc.ts";
import { rangeRootQuery, type RangeQueryRequest } from "../../../packages/runtime/src/range-query.ts";
import { stageRangeOutcomes } from "../../../packages/runtime/src/range-outcomes.ts";
import { parse, stringify } from "../../../packages/runtime/src/wire.ts";
import { OrdinaryOutcomes } from "../outcomes/ordinary.ts";
import { checkMetrics, checkOutcome, checkPath, checkReadOnly, counts, reconcile, type Config } from "./check.ts";

type Env = { POINTS: DurableObjectNamespace<PointOwner> };
type Id = GenericId<"notes">;
const shard = "org:a", generation = 1;
const now = () => 1_800_000_000_000;
const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
  notes: defineTable({ org: v.string(), n: v.number() }, { idPrefix: "note" }).shard("org", "org"),
} });
const get = queryGeneric({ args: { id: v.id("notes") }, handler: ({ db }, { id }) => db.get(id)! });
function patchDefinition(onRun?: () => void) {
  return mutationGeneric({
    ...(onRun && { shard: { org: fromAuth("org") } }), args: { id: v.id("notes") },
    handler: ({ db }, { id }) => {
      onRun?.();
      const n = Number(db.get(id)!.n) + 1;
      db.patch(id, { n });
      return { _id: id, n };
    },
  });
}
const patch = patchDefinition();

// The fixture supplies the verified user separately on each side of the RPC.
const reader = () => ({ subject: "user", claims: { org: "a" } });
const readName = "notes:read";
function readDefinition(onRun: () => void) {
  return queryGeneric({
    shard: { org: fromAuth("org") }, args: { id: v.id("notes") },
    handler: (ctx, { id }) => {
      onRun();
      const row = ctx.db.get(id)!;
      return { id: row._id, n: row.n, at: ctx.now, user: ctx.auth.getUserIdentity()?.subject };
    },
  });
}

function queryDispatcher(onRun: () => void) {
  return rangeRootQuery({ schema, functions: { notes: { read: readDefinition(onRun) } } }, readName);
}
const querySender = queryDispatcher(() => { throw new Error("Ran query on Worker"); });

const fn = "notes:patch";
const sender = rangeDispatch("fresh", schema, fn, patch.args);
const receiver = rangeDispatch("fresh", schema, fn, patch.args);

const credential = "point-fixture";
function unexpected() { throw new Error("Ran handler outside an owner"); }
function admission() {
  let verified = 0, admitted = 0;
  return {
    verifier: { async verify(token: string) { verified++; return token === credential ? reader() : null; } },
    async admit(user: { subject: string }, access: { shard: string }) {
      admitted++;
      return user.subject === "user" && access.shard === shard;
    },
    check(expected: number) {
      if (verified !== expected || admitted !== expected) throw new Error("Unexpected RPC authorization count");
    },
  };
}
function install(entries: RangeEntry[], auth: ReturnType<typeof admission>, onRead: () => void = unexpected, onPatch: () => void = unexpected, origin?: string) {
  const notes = { read: readDefinition(onRead), patch: patchDefinition(onPatch) };
  return fixedRangeRpc({ schema, functions: { notes }, ...(origin && { app: defineApp({ origins: [origin] }) }) }, { shard, generation, entries, version: 1 },
    "points-v1", { queries: [readName], mutations: [fn] }, auth, now);
}

export function browserInstallation(entries: RangeEntry[], origin: string) {
  return install(entries, admission(), unexpected, unexpected, origin);
}

export class PointOwner extends DurableObject<Env> {
  private driver = new DoSqlDriver(this.ctx.storage);
  private engine?: Engine;
  private ordinary = new OrdinaryOutcomes(this.driver);
  private received = counts();
  private dispatchedGets = 0;
  private queryReceiver = queryDispatcher(() => {
    this.received.gets++;
    this.dispatchedGets++;
  });
  private reads = 0;
  private published = false;
  private auth = admission();
  private rpc?: RangePeer;
  private staticStamp?: string;

  private installRpc(entries: RangeEntry[], directory: boolean) {
    const installed = directory ? install(entries, this.auth) : install(entries, this.auth, () => {
      this.received.gets++;
      this.dispatchedGets++;
    }, () => this.received.patches++);
    this.staticStamp = installed.stamp;
    this.rpc = installed.object(this.driver, this.ctx.id.name);
  }

  async publishedMap(expected: Parameters<RangePeer["publishedMap"]>[0]) {
    if (!this.rpc || !this.published) throw new Error("Missing fixed directory");
    this.reads++;
    const db = this.driver, writes = db.rowsWritten, guard = db.guardRows.rowsWritten;
    const map = await this.rpc.publishedMap(expected);
    checkReadOnly(db.rowsWritten - writes, db.guardRows.rowsWritten - guard);
    return map;
  }

  async publishedCall(delivery: RangeDelivery) {
    if (!this.rpc || !this.engine) throw new Error("Missing fixed owner");
    const db = this.driver, writes = db.rowsWritten, guard = db.guardRows.rowsWritten;
    const { gets, patches } = this.received;
    const answer = await this.rpc.publishedCall(delivery);
    const { refused, replays } = this.received;
    this.auth.check(gets + patches + refused + replays + 1);
    const query = delivery.kind === "query", applied = this.received.patches - patches;
    if (this.received.gets - gets !== Number(query && answer.ok) || applied > Number(!query && answer.ok))
      throw new Error("Unexpected handler execution");
    if (!answer.ok) this.received.refused++;
    else if (!query && !applied) this.received.replays++;
    if (!applied) checkReadOnly(db.rowsWritten - writes, db.guardRows.rowsWritten - guard);
    return answer;
  }

  // Control RPCs are separate from directory reads and application calls.
  publish(entries: RangeEntry[], version: number, fixed = false) {
    if ((version === 1) === this.published) throw new Error("Unexpected directory initialization");
    if (fixed && version === 1) this.installRpc(entries, true);
    this.metadata({ shard, generation, version }, entries);
    this.published = true;
  }
  bind(entry: RangeEntry) {
    if (!this.engine) throw new Error("Owner restarted");
    this.metadata({ shard, generation, ...entry, state: "serving" }, []);
  }
  private metadata(head: object, entries: RangeEntry[]) {
    const db = this.driver;
    db.transaction(() => {
      db.exec("CREATE TABLE IF NOT EXISTS _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
      db.exec("DELETE FROM _ember_rt_meta");
      db.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", entries.length ? "range:head" : "range:binding", JSON.stringify({ ...head, staticStamp: this.staticStamp }));
      entries.forEach((e, i) => db.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", "range:entry:" + String(i).padStart(5, "0"), JSON.stringify(e)));
    });
  }
  setup(ids: Id[], entry: RangeEntry | null, retained: boolean, fixed?: RangeEntry[]) {
    if (fixed) this.installRpc(fixed, false);
    const options = { schema, driver: this.driver, now, shardName: () => shard, bornAs: shard };
    const engine = this.engine = entry ? rootRangeEngine(options, shard, "create", { ...entry, draws: 256 }) : createEngine(options);
    if (entry) this.bind(entry);
    else engine.migrate();
    if (retained) {
      if (entry) stageRangeOutcomes(this.driver, now());
      else this.driver.transaction(() => this.ordinary.setup());
    }
    for (let i = 0; i < ids.length; i += 64) engine.runMutation(mutationGeneric({ handler: ({ db }) => {
      for (const id of ids.slice(i, i + 64)) db.insert("notes", { org: "a", n: 0 }, { id });
    } }), {});
  }
  directory() {
    if (!this.published) throw new Error("Directory restarted");
    this.reads++;
    return readRangeMap(this.driver, this.ctx.id.name, shard);
  }
  invoke(route: RangeRoute | null, input: string) {
    const engine = this.engine;
    if (!engine) throw new Error("Owner restarted");
    const run = () => {
      const { id, write } = JSON.parse(input) as { id: Id; write: boolean };
      if (write) this.received.patches++;
      else this.received.gets++;
      const row = (write ? engine.runMutation(patch, { id }) : engine.runQuery(get, { id })).value as { _id: string; n: number };
      return { id: row._id, n: Number(row.n) };
    };
    if (!route) return { ok: true, value: this.driver.transaction(run) } as const;
    const result = runOnRange(this.driver, this.ctx.id.name, route, run);
    if (!result.ok) this.received.refused++;
    return result;
  }
  query(route: RangeRoute, request: RangeQueryRequest) {
    const db = this.driver;
    const writes = db.rowsWritten, guard = db.guardRows.rowsWritten, before = this.dispatchedGets;
    const answer = this.queryReceiver.receive(db, this.ctx.id.name, route, request, reader());
    checkReadOnly(db.rowsWritten - writes, db.guardRows.rowsWritten - guard);
    if (this.dispatchedGets - before !== Number(answer.ok)) throw new Error("Unexpected query execution count");
    if (!answer.ok) this.received.refused++;
    return answer;
  }
  mutate(route: RangeRoute | null, request: RangeInvocation) {
    const engine = this.engine, db = this.driver;
    if (!engine) throw new Error("Owner restarted");
    const writes = db.rowsWritten, guard = db.guardRows.rowsWritten, before = this.received.patches;
    const apply = (args: unknown) => {
      this.received.patches++;
      return stringify(engine.runMutation(patch, args).value);
    };
    const answer = route ? receiver.receive(db, this.ctx.id.name, route, request, "fresh", {
      local: point => point?.table === "notes" && groupToken(point.id) === route.token,
      apply,
    }, now) : { ok: true, value: this.ordinary.run(request, 2, () => apply(parse(request.args)), now()) } as const;
    if (!answer.ok) this.received.refused++;
    else if (before === this.received.patches) this.received.replays++;
    if (!answer.ok || before === this.received.patches)
      checkReadOnly(db.rowsWritten - writes, db.guardRows.rowsWritten - guard);
    return answer;
  }
  audit(ids: Id[]) {
    const engine = this.engine;
    if (!engine || this.driver.exec("SELECT count(*) AS n FROM notes").rows[0]?.n !== ids.length)
      throw new Error("Missing owner or unexpected document count");
    const values = ids.map(id => {
      const row = engine.runQuery(get, { id }).value as { _id: string; n: number };
      if (row._id !== id) throw new Error("Wrong document");
      return Number(row.n);
    });
    return { received: this.received, dispatchedGets: this.dispatchedGets, values };
  }
  directoryReads() {
    if (!this.published) throw new Error("Directory restarted");
    return this.reads;
  }
}

function workload(env: Env, { seed, operations, ranges, retained = false, dispatchQueries = false, fixedRpc = false }: Config) {
  if (fixedRpc && !dispatchQueries) throw new Error("Fixed RPC requires registered queries");
  if (dispatchQueries && (!ranges || !retained)) throw new Error("Dispatched queries require retained range patches");
  const changes = !ranges ? 0 : dispatchQueries ? 2 : 1;
  let version = 1, controlRPCs = 0;
  const random = seededRandom(seed);
  const ids = Array.from({ length: 1024 }, (_, i) => makeIdMicros("note", now() * 1000 - i, random) as Id);
  const expected = new Map(ids.map(id => [id as string, 0]));
  const directory = ranges ? rangeDirectoryName(shard) : "";
  const width = 65536 / (ranges || 1);
  const entries = Array.from({ length: ranges || 1 }, (_, i) => ({
    lo: i * width, hi: (i + 1) * width, owner: i + 1, epoch: 1,
  }));
  const owners = entries.map(({ owner }) => ({
    name: ranges ? rangeOwnerName({ shard, generation, owner }) : shard, ids: [] as Id[], sent: counts(),
  }));
  const bucket = (id: Id) => Math.floor(groupToken(id) / width);
  for (const id of ids) owners[bucket(id)]!.ids.push(id);
  const stub = (name: string) => env.POINTS.get(env.POINTS.idFromName(name));
  const path: string[] = [];
  let reads = 0, completed = 0, direct = 0, replayed = 0;
  const router = new RangeRouter(async name => {
    path.push(name);
    reads++;
    return stub(name).directory();
  }, Date.now);

  // Both epoch changes keep the same owner. The patch must start on the
  // query's refreshed map, even though epoch 1 would also get a refusal.
  function checkRefresh(index: number, route: RangeRoute, accepted: boolean) {
    const step = index - operations / 2;
    if (step !== 0 && step !== 1) return;
    const expected = 1 + step + Number(accepted);
    if (route.epoch !== expected || route.version !== expected)
      throw new Error(`Unexpected map or epoch at ${index}, expected ${expected}`);
  }

  const auth = admission();
  // Observe calls on the actual namespace selected by the bound Worker.
  // Any access to the ordinary shard namespace invalidates the run.
  function observe(name: string, peer: RangePeer): RangePeer {
    return {
      publishedMap(expected) {
        path.push(name);
        reads++;
        return peer.publishedMap(expected);
      },
      async publishedCall(call) {
        const replay = completed === operations;
        const index = replay ? 2 * replayed + 1 : completed;
        const id = ids[Math.floor(index / 2) % ids.length]!;
        const sent = owners[bucket(id)]!.sent;
        const op = call.kind === "query" ? call.request : call.request.op;
        if (call.route.token !== groupToken(id) || op.args !== stringify({ id }) ||
            call.kind !== (index % 2 ? "mutation" : "query") ||
            (call.kind === "mutation" && call.request.op.mid !== String(index))) throw new Error("Changed fixed call");
        path.push(name);
        const answer = await peer.publishedCall(call);
        if (!replay) checkRefresh(index, call.route, answer.ok);
        if (!answer.ok) sent.refused++;
        else if (replay) sent.replays++;
        else if (call.kind === "query") sent.gets++;
        else sent.patches++;
        return answer;
      },
    };
  }
  const rpc = fixedRpc ? install(entries, auth).boundWorker({
    get SHARD(): never { throw new Error("Unexpected ordinary shard access"); },
    EMBER_LOCATION_HINT: "wnam",
  }, {
    idFromName: name => env.POINTS.idFromName(name),
    get(id, options) {
      if (!id.name || options?.locationHint !== "wnam") throw new Error("Missing bound Worker destination or hint");
      return observe(id.name, env.POINTS.get(id, options));
    },
  }) : undefined;
  let initialMetrics: ReturnType<NonNullable<typeof rpc>["metrics"]> | undefined;

  async function dispatchedGet(index: number, id: Id, n: number) {
    const owner = owners[bucket(id)]!;
    const request = { shard, generation, fn: readName, args: stringify({ id }), time: now() + index };
    const result = rpc ? await rpc.query(request, credential) : await querySender.dispatch(router, request, reader(), async (name, route, input) => {
      if (route.token !== groupToken(id) || input.args !== request.args) throw new Error("Changed query");
      path.push(name);
      const answer = await stub(name).query(route, input);
      checkRefresh(index, route, answer.ok);
      if (!answer.ok) owner.sent.refused++;
      else owner.sent.gets++;
      return answer;
    });
    if (!result.ok || result.value !== stringify({ id, n, at: request.time, user: "user" }))
      throw new Error(`Wrong query response at ${index}`);
  }

  async function retainedPatch(index: number, id: Id, n: number, replay: boolean) {
    const owner = owners[bucket(id)]!;
    const input = { shard, generation, fn, args: stringify({ id }), clientId: "tab", mid: String(index), time: now(), seed };
    const request = { ...input, identity: "user" };
    const send = async (name: string, route: RangeRoute | null, input: RangeInvocation) => {
      if (route && route.token !== groupToken(id) || JSON.stringify(input) !== JSON.stringify(request))
        throw new Error("Changed patch");
      path.push(name);
      const answer = await stub(name).mutate(route, input);
      if (dispatchQueries && route && !replay) checkRefresh(index, route, answer.ok);
      if (!answer.ok) owner.sent.refused++;
      else if (replay) owner.sent.replays++;
      else owner.sent.patches++;
      return answer;
    };
    const answer = rpc ? await rpc.mutation(input, credential) : ranges ? await sender.dispatch(router, request, send) : await send(shard, null, request);
    checkOutcome(answer.ok && answer.value, id, n);
  }

  return {
    async setup() {
      if (expected.size !== ids.length || operations % 4 || operations < 200) throw new Error("Invalid workload");
      for (const [i, owner] of owners.entries()) {
        if (!owner.ids.length) throw new Error("Empty owner");
        await stub(owner.name).setup(owner.ids, ranges ? entries[i]! : null, retained, fixedRpc ? entries : undefined);
      }
      if (ranges) await stub(directory).publish(entries, 1, fixedRpc);
    },
    async batch(start: number, end: number) {
      if (completed !== start || end > operations) throw new Error("Incomplete traffic");
      for (; completed < end; completed++) {
        const id = ids[Math.floor(completed / 2) % ids.length]!;
        const write = completed % 2 === 1;
        const i = bucket(id), owner = owners[i]!;
        const stale = !!ranges && (completed === operations / 2 + 1 || (dispatchQueries && completed === operations / 2));
        if (stale) {
          const entry = entries[i]!;
          entries[i] = { ...entry, epoch: entry.epoch + 1 };
          await stub(owner.name).bind(entries[i]!);
          controlRPCs++;
          await stub(directory).publish(entries, ++version);
          controlRPCs++;
        }
        path.length = 0;
        const n = expected.get(id)! + Number(write);
        if (!write && dispatchQueries) await dispatchedGet(completed, id, n);
        else if (write && retained) await retainedPatch(completed, id, n, false);
        else {
          const request = JSON.stringify({ id, write, index: completed });
          const send = async (name: string, route: RangeRoute | null, input: string) => {
            if (input !== request || route && route.token !== groupToken(id)) throw new Error("Changed request");
            path.push(name);
            const answer = await stub(name).invoke(route, input);
            if (!answer.ok) owner.sent.refused++;
            else if (write) owner.sent.patches++;
            else owner.sent.gets++;
            return answer;
          };
          const token = groupToken(id);
          const result = !ranges ? await send(shard, null, request) : write
            ? await router.call(shard, token, request, send)
            : await router.readPoint(shard, { table: "notes", id, token }, request, async (name, route, input) => {
              const answer = await send(name, route, input);
              return answer.ok ? { ok: true, value: { kind: "found", value: answer.value } } : answer;
            });
          if (!result.ok || result.value?.id !== id || result.value.n !== n) throw new Error(`Wrong response at ${completed}`);
        }
        if (rpc) auth.check(completed + 1);
        checkPath(completed, path, owner.name, directory, stale);
        if (path.length === 1) direct++;
        expected.set(id, n);
      }
    },
    async replay(start: number, end: number) {
      if (!retained || completed !== operations || replayed !== start || end > operations / 2)
        throw new Error("Incomplete replay");
      if (!start) initialMetrics = rpc?.metrics();
      for (; replayed < end; replayed++) {
        const index = 2 * replayed + 1, id = ids[replayed % ids.length]!;
        path.length = 0;
        // Expect the original increment even when newer patches changed the row.
        await retainedPatch(index, id, 1 + Math.floor(replayed / ids.length), true);
        if (rpc) auth.check(completed + replayed + 1);
        checkPath(index, path, owners[bucket(id)]!.name, directory, false);
      }
    },
    async finish() {
      const received = counts();
      let dispatchedGets = 0;
      for (const { name, ids, sent } of owners) {
        const audit = await stub(name).audit(ids);
        reconcile(sent, audit.received, ids, audit.values, expected);
        if (audit.dispatchedGets !== (dispatchQueries ? sent.gets : 0)) throw new Error("Query dispatcher bypassed");
        dispatchedGets += audit.dispatchedGets;
        received.gets += audit.received.gets;
        received.patches += audit.received.patches;
        received.refused += audit.received.refused;
        received.replays += audit.received.replays;
      }
      const directoryRPCs = ranges ? await stub(directory).directoryReads() : 0;
      if (completed !== operations || received.gets !== operations / 2 || received.patches !== operations / 2 ||
          controlRPCs !== 2 * changes || received.refused !== changes || directoryRPCs !== reads || reads !== (ranges ? changes + 1 : 0) ||
          replayed !== (retained ? operations / 2 : 0) || received.replays !== replayed ||
          direct !== operations - reads || direct < operations * 0.99) throw new Error("Invalid point RPC counts");
      const metrics = rpc?.metrics();
      if (fixedRpc) {
        if (!initialMetrics || !metrics) throw new Error("Missing Worker snapshots");
        checkMetrics(initialMetrics, ranges, completed, 0);
        checkMetrics(metrics, ranges, completed, replayed);
      }
      const { replays, ...first } = received;
      return { completed, ...first, ...(retained && { replays }), ...(dispatchQueries && { dispatchedGets }),
        ...(rpc && { initialMetrics, metrics }),
        ownerRPCs: received.gets + received.patches + received.refused + replays, directoryRPCs, direct,
        verified: expected.size, setupRPCs: owners.length + Number(!!ranges), controlRPCs,
        verificationRPCs: owners.length + Number(!!ranges) };
    },
  };
}

let run: ReturnType<typeof workload> | undefined;
export default {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/setup") {
      if (run) throw new Error("Reused Worker");
      run = workload(env, await request.json<Config>());
      await run.setup();
    } else if (!run) throw new Error("Worker restarted");
    else if (pathname === "/finish") return Response.json(await run.finish());
    else if (pathname === "/replay") await run.replay(Number(searchParams.get("start")), Number(searchParams.get("end")));
    else await run.batch(Number(searchParams.get("start")), Number(searchParams.get("end")));
    return new Response("ok");
  },
} satisfies ExportedHandler<Env>;
