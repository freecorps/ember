import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { bucketOf, defineSchema, defineShard, defineTable, DIR_PROTOCOL, v, type CatalogScope } from "@freecorps/ember-server";
import { DirBucket, DirRoot, refuse } from "../src/directory.ts";
import { enableCatalog, prepareCatalog } from "../src/range-enrollment.ts";
import { beginCreation, probeLegacyShard } from "../src/range-journal.ts";
import { initialOwnerTurn } from "../src/range-owner.ts";
import { provisionRange, type CreationTransport } from "../src/range-provision.ts";
import { rangeDirectoryName, rangeOwnerName, readRangeMap } from "../src/ranges.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";

const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
  notes: defineTable({ org: v.string() }).shard("org", "org"),
} });
const record = { layout: "buckets", n: 16, incarnation: "0123456789abcdef" } as const;
const unused = (): never => { throw new Error("Unexpected call"); };

function turn<T>(name: string, run: (s: DurableObjectState) => T | Promise<T>) {
  return runInDurableObject(env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(name)), (_i, s) => run(s));
}
function root<T>(run: (r: DirRoot) => Promise<T>, persisted = true) {
  return turn("_dir:root", s => run(new DirRoot(s.storage, { kind: "root" }, persisted, {
    layout: () => null, gen: () => 0, local: false, registry: undefined, project: "test", env: "test",
    evidence: async () => ({ rootDoId: null, traces: false }), kinds: unused,
  })));
}
const probe: CreationTransport["probe"] = (name, scope, j) =>
  turn(name, s => probeLegacyShard(new DoSqlDriver(s.storage), s.id.name, scope, j));
function tenant(shard: string) {
  const b = bucketOf(shard, record.n), directory = rangeDirectoryName(shard);
  const deployment = { ...record, environment: "test", bucket: b, kind: "org", schema: schema.manifest.version };
  const attempt = (scope: CatalogScope, io: CreationTransport) => turn(directory, async s => {
    const db = new DoSqlDriver(s.storage);
    const answer = await provisionRange(db, s.id.name, shard, scope, io);
    return { answer, writes: db.rowsWritten };
  });
  const unfinished = () => turn(directory, s => {
    const db = new DoSqlDriver(s.storage);
    expect(() => readRangeMap(db, s.id.name, shard)).toThrow("Missing range directory");
    return beginCreation(db, s.id.name, shard, deployment.schema, unused);
  });

  return { shard, b, directory, deployment, attempt, unfinished };
}

it("restarts after losing each committed reply and publishes only the selected serving copy", async () => {
  const { shard, b, deployment, attempt, unfinished } = tenant("org:first");
  const lost = new Set(["root", "claim", "stage", "activate"]);
  const drop = (step: string) => { if (lost.delete(step)) throw new Error("Lost " + step); };
  const bucket = <T>(run: (c: DirBucket) => Promise<T>, persisted = true) =>
    turn("_dir:" + b, s => run(new DirBucket(s.storage, { kind: "bucket", b }, persisted, async a => {
      const answer = await root(r => r.occupy(a));
      if (a.pairs.some(([, kind]) => kind === "org")) drop("root");
      return answer;
    }, [deployment])));
  expect(await root(r => r.adopt({ record }), false)).toMatchObject({ ok: true });
  const scope = await bucket(async c => {
    let i = 0;
    while (bucketOf("team:" + i, record.n) !== b) i++;
    expect(await c.register({ ...record, b, p: DIR_PROTOCOL, shard: "team:" + i })).toMatchObject({ ok: true });
    const pin = prepareCatalog(c, deployment);
    expect(enableCatalog(c, deployment, pin)).toBe(true);
    return pin;
  }, false);
  const copies = new Set<string>();
  const io: CreationTransport = {
    probe,
    async claim(target, j, proof) {
      expect(target).toBe(b);
      const ack = await bucket(c => c.claimRange(2, j, proof));
      expect(ack.ok).toBe(true);
      drop("claim");
      return ack;
    },
    async owner(name, j) {
      expect(name).toBe(rangeOwnerName({ shard, generation: 1, owner: 1 }));
      const ack = await turn(name, s => initialOwnerTurn(new DoSqlDriver(s.storage), s.id.name, schema, j));
      if (ack.kind !== "claimed") copies.add(ack.copy);
      drop(j.phase);
      return ack;
    },
  };
  const ids = new Set<string>();
  for (const [step, phase] of [["root", "claim"], ["claim", "claim"], ["stage", "stage"], ["activate", "activate"]]) {
    await expect(attempt(scope, io)).rejects.toThrow("Lost " + step);
    const j = await unfinished();
    ids.add(j.id);
    expect(j.phase).toBe(phase);
    if (phase === "activate") expect(copies).toEqual(new Set([j.copy]));
    if (step === "root") {
      expect(await root(r => r.occupancy({ p: DIR_PROTOCOL, record, ns: "shards", grp: "org" })))
        .toMatchObject({ ok: true, buckets: [["shards", "org", b]] });
      expect(await bucket(async c => c.stats().shards)).toBe(1);
    }
  }
  const { answer } = await attempt(scope, io);
  expect(answer).toEqual({ ok: true, map: { shard, generation: 1, version: 1,
    entries: [{ lo: 0, hi: 65536, owner: 1, epoch: 1 }] } });
  expect(ids.size).toBe(1);
  expect(copies.size).toBe(1);
  expect(await bucket(async c => c.stats().shards)).toBe(2);
  expect(await attempt(scope, { probe: unused, claim: unused, owner: unused })).toEqual({ answer, writes: 0 });
});

it("stops before creation on wrong scope and before a claim on legacy storage or a changed pin", async () => {
  const { shard, b, directory, deployment, attempt, unfinished } = tenant("org:legacy");
  const scope = { ...deployment, storage: crypto.randomUUID() };
  const io = { probe, claim: unused, owner: unused };
  await expect(attempt({ ...scope, bucket: (b + 1) % record.n }, io)).rejects.toThrow("Wrong range creation scope");
  await turn(directory, s => expect(s.storage.sql.exec("SELECT name FROM sqlite_master").toArray()).toEqual([]));
  const changed: CreationTransport["probe"] = (name, pin, j) => probe(name, { ...pin, storage: crypto.randomUUID() }, j);
  expect((await attempt(scope, { ...io, probe: changed })).answer).toMatchObject({ ok: false, reason: "legacy-probe" });
  await turn(shard, s => { s.storage.sql.exec("CREATE TABLE old (k TEXT)"); });
  expect((await attempt(scope, io)).answer).toMatchObject({ ok: false, reason: "legacy-probe" });
  expect((await unfinished()).phase).toBe("claim");
});

it("passes backpressure through once and rejects another creation or a stale step", async () => {
  const { deployment, attempt, unfinished } = tenant("org:busy");
  const scope = { ...deployment, storage: crypto.randomUUID() };
  const busy = { ...refuse("DirectoryBusy", "admission", "Busy"), retryAfterMs: 27 };
  let calls = 0;
  const io: CreationTransport = { probe, claim: async () => { calls++; return busy; }, owner: unused };
  expect((await attempt(scope, io)).answer).toEqual(busy);
  expect(calls).toBe(1);
  const j = await unfinished();
  const claimed = { ...j, ok: true, kind: "claimed" } as const;
  await expect(attempt(scope, { ...io, claim: async () => ({ ...claimed, id: crypto.randomUUID() }) }))
    .rejects.toThrow("Unexpected range creation reply");
  expect(await unfinished()).toEqual(j);
  await expect(attempt(scope, { probe, claim: async () => claimed, owner: async () => {
    if (++calls > 2) return unused();
    return claimed;
  } })).rejects.toThrow("Unexpected range creation reply");
  expect(await unfinished()).toEqual({ ...j, phase: "stage" });
});

it("joins a creator that published while the first claim reply was in flight", async () => {
  const { shard, directory, deployment } = tenant("org:joined");
  const pin = { ...deployment, storage: crypto.randomUUID() };
  await turn(directory, async s => {
    const db = new DoSqlDriver(s.storage);
    const copy = crypto.randomUUID();
    let writes = 0;
    const second: CreationTransport = {
      probe,
      claim: async (_, j) => ({ ...j, ok: true, kind: "claimed" }),
      owner: async (_, j) => ({ ...j, ok: true, kind: j.phase === "stage" ? "staged" : "activated", copy }),
    };
    const answer = await provisionRange(db, s.id.name, shard, pin, {
      probe, owner: unused,
      async claim(_, j) {
        const joined = await provisionRange(db, s.id.name, shard, pin, second, unused);
        expect(joined.ok).toBe(true);
        writes = db.rowsWritten;
        return { ...j, ok: true, kind: "claimed" };
      },
    });
    expect(answer).toEqual({ ok: true, map: readRangeMap(db, s.id.name, shard) });
    expect(writes).toBeGreaterThan(0);
    expect(db.rowsWritten).toBe(writes);
  });
});
