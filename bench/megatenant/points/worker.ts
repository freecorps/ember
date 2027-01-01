// Local fixture only. No public routes, deployment bindings or singleton namespaces.
import { DurableObject } from "cloudflare:workers";
import { createEngine, defineSchema, defineShard, defineTable, makeIdMicros, mutationGeneric, queryGeneric,
  seededRandom, v, type Engine, type GenericId, type RangeEntry, type RangeRoute } from "@freecorps/ember-server";
import { groupToken } from "../../../packages/server/src/groups.ts";
import { rootRangeEngine } from "../../../packages/server/src/range-storage.ts";
import { RangeRouter, rangeDirectoryName, rangeOwnerName, readRangeMap, runOnRange } from "../../../packages/runtime/src/ranges.ts";
import { DoSqlDriver } from "../../../packages/runtime/src/sql-driver.ts";
import { checkPath, counts, reconcile, type Config } from "./check.ts";

type Env = { POINTS: DurableObjectNamespace<PointOwner> };
type Id = GenericId<"notes">;
const shard = "org:a", generation = 1;
const now = () => 1_800_000_000_000;
const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
  notes: defineTable({ org: v.string(), n: v.number() }, { idPrefix: "note" }).shard("org", "org"),
} });
const get = queryGeneric({ args: { id: v.id("notes") }, handler: ({ db }, { id }) => db.get(id)! });
const patch = mutationGeneric({ args: { id: v.id("notes") }, handler: ({ db }, { id }) => {
  const n = Number(db.get(id)!.n) + 1;
  db.patch(id, { n });
  return { _id: id, n };
} });

export class PointOwner extends DurableObject<Env> {
  private driver = new DoSqlDriver(this.ctx.storage);
  private engine?: Engine;
  private received = counts();
  private reads = 0;
  private published = false;

  // Control RPCs are separate from directory reads and application calls.
  publish(entries: RangeEntry[], version: number) {
    if ((version === 1) === this.published) throw new Error("Unexpected directory initialization");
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
      db.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", entries.length ? "range:head" : "range:binding", JSON.stringify(head));
      entries.forEach((e, i) => db.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", "range:entry:" + String(i).padStart(5, "0"), JSON.stringify(e)));
    });
  }
  setup(ids: Id[], entry: RangeEntry | null) {
    const options = { schema, driver: this.driver, now, shardName: () => shard, bornAs: shard };
    const engine = this.engine = entry ? rootRangeEngine(options, shard, "create", { ...entry, draws: 256 }) : createEngine(options);
    if (entry) this.bind(entry);
    else engine.migrate();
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
  audit(ids: Id[]) {
    const engine = this.engine;
    if (!engine || this.driver.exec("SELECT count(*) AS n FROM notes").rows[0]?.n !== ids.length)
      throw new Error("Missing owner or unexpected document count");
    const values = ids.map(id => {
      const row = engine.runQuery(get, { id }).value as { _id: string; n: number };
      if (row._id !== id) throw new Error("Wrong document");
      return Number(row.n);
    });
    return { received: this.received, values };
  }
  directoryReads() {
    if (!this.published) throw new Error("Directory restarted");
    return this.reads;
  }
}

function workload(env: Env, { seed, operations, ranges }: Config) {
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
  let reads = 0, completed = 0, direct = 0;
  const router = new RangeRouter(async name => {
    path.push(name);
    reads++;
    return stub(name).directory();
  }, Date.now);

  return {
    async setup() {
      if (expected.size !== ids.length || operations % 4 || operations < 200) throw new Error("Invalid workload");
      for (const [i, owner] of owners.entries()) {
        if (!owner.ids.length) throw new Error("Empty owner");
        await stub(owner.name).setup(owner.ids, ranges ? entries[i]! : null);
      }
      if (ranges) await stub(directory).publish(entries, 1);
    },
    async batch(start: number, end: number) {
      if (completed !== start || end > operations) throw new Error("Incomplete traffic");
      for (; completed < end; completed++) {
        const id = ids[Math.floor(completed / 2) % ids.length]!;
        const write = completed % 2 === 1;
        const i = bucket(id), owner = owners[i]!;
        const stale = !!ranges && completed === operations / 2 + 1;
        if (stale) {
          entries[i] = { ...entries[i]!, epoch: 2 };
          await stub(owner.name).bind(entries[i]!);
          await stub(directory).publish(entries, 2);
        }
        const request = JSON.stringify({ id, write, index: completed });
        path.length = 0;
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
        checkPath(completed, path, owner.name, directory, stale);
        if (path.length === 1) direct++;
        const n = expected.get(id)! + Number(write);
        if (!result.ok || result.value?.id !== id || result.value.n !== n) throw new Error(`Wrong response at ${completed}`);
        expected.set(id, n);
      }
    },
    async finish() {
      const received = counts();
      for (const { name, ids, sent } of owners) {
        const audit = await stub(name).audit(ids);
        reconcile(sent, audit.received, ids, audit.values, expected);
        received.gets += audit.received.gets;
        received.patches += audit.received.patches;
        received.refused += audit.received.refused;
      }
      const directoryRPCs = ranges ? await stub(directory).directoryReads() : 0;
      if (completed !== operations || received.gets !== operations / 2 || received.patches !== operations / 2 ||
          received.refused !== Number(!!ranges) || directoryRPCs !== reads || reads !== (ranges ? 2 : 0) ||
          direct !== operations - reads || direct < operations * 0.99) throw new Error("Invalid point RPC counts");
      return { completed, ...received, ownerRPCs: completed + received.refused, directoryRPCs, direct,
        verified: expected.size, setupRPCs: owners.length + Number(!!ranges), controlRPCs: ranges ? 2 : 0,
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
    else await run.batch(Number(searchParams.get("start")), Number(searchParams.get("end")));
    return new Response("ok");
  },
} satisfies ExportedHandler<Env>;
