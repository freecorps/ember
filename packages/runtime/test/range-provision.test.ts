import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { bucketOf, defineErrors, defineSchema, defineShard, defineTable, DIR_PROTOCOL, EmberError, fromAuth, makeConvexId, makeIdMicros, mutationGeneric, mutationHome, queryGeneric, seededRandom, unsafeRef, v,
  type AdmitShard, type CatalogScope, type CreationJournal, type GenericId, type Identity, type RangeRoute } from "@freecorps/ember-server";
import { groupToken } from "../../server/src/groups.ts";
import { initialLocator } from "../../server/src/range-ids.ts";
import { input, probes } from "./worker.ts";
import { AdmissionLimited } from "../src/organizations.ts";
import { codeVersionOf } from "../src/behind.ts";
import type { ReadInventory } from "../src/range-inventory.ts";
import { inspectRangeDeployment, rangeBoot } from "../src/range-object.ts";
import { rangeRpc, type RangeDelivery, type RangePeer } from "../src/range-rpc.ts";
import { checkPreflight } from "./range-preflight.ts";
import { checkedRangeName, rangeStub, type RangeNamespace } from "../src/stubs.ts";
import { rangeRootMutation, type PublishedMutation } from "../src/range-mutation.ts";
import { DirBucket, DirRoot, refuse } from "../src/directory.ts";
import { enableCatalog, prepareCatalog } from "../src/range-enrollment.ts";
import { acknowledgeCreation, beginCreation, probeLegacyShard, readPublishedRange } from "../src/range-journal.ts";
import { rangeMutationPlan } from "../src/range-placement.ts";
import { initialOwnerTurn } from "../src/range-owner.ts";
import { provisionRange, type CreationTransport } from "../src/range-provision.ts";
import { rangeRootQuery, type RangeQueryRequest } from "../src/range-query.ts";
import { RangeRouter, rangeDirectoryName, rangeOwnerName, readRangeMap } from "../src/ranges.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";

const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
  notes: defineTable({ org: v.string(), n: v.int64() }).shard("org", "org"),
  replies: defineTable({ org: v.string(), note: v.id("notes") }).shard("org", "org").within("notes", "note"),
} });
const record = { layout: "buckets", n: 16, incarnation: "0123456789abcdef" } as const;
const unused = (): never => { throw new Error("Unexpected call"); };

const box = (name: string) => env.RANGE_BOX.get(env.RANGE_BOX.idFromName(name));
function turn<T>(name: string, run: (s: DurableObjectState) => T | Promise<T>) {
  if (name.startsWith("_range:") || name.startsWith("_ranges:"))
    return runInDurableObject(box(name), (_i, s) => run(s));
  return runInDurableObject(env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(name)), (_i, s) => run(s));
}
function root<T>(run: (r: DirRoot) => Promise<T>, persisted = true, name = "_dir:root") {
  return turn(name, s => run(new DirRoot(s.storage, { kind: "root" }, persisted, {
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
  const adopted = await root(r => r.adopt({ record }), false);
  if (!adopted.ok) throw new Error("Missing root");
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
      const ack = await turn(name, s => initialOwnerTurn(new DoSqlDriver(s.storage), s.id.name, installed(), j));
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
  if (!answer.ok) throw new Error("Missing publication");
  const publication = { plan: "single-v1", shard, schema: deployment.schema, phase: "published",
    id: [...ids][0]!, copy: [...copies][0]! } as const;
  expect(answer).toEqual({ ok: true, publication, map: { shard, generation: 1, version: 1,
    entries: [{ lo: 0, hi: 65536, owner: 1, epoch: 1 }] } });
  expect(ids.size).toBe(1);
  expect(copies.size).toBe(1);
  expect(await bucket(async c => c.stats().shards)).toBe(2);
  expect(await attempt(scope, { probe: unused, claim: unused, owner: unused })).toEqual({ answer, writes: 0 });
  await rpcCalls(answer.publication);
  await firstReads(answer.publication);
  await bucket(c => checkInventory(c, scope, publication, adopted.dirDoId));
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
    expect(answer).toEqual({ ok: true, map: readRangeMap(db, s.id.name, shard),
      publication: { ...beginCreation(db, s.id.name, shard, deployment.schema, unused), phase: "published", copy } });
    expect(writes).toBeGreaterThan(0);
    expect(db.rowsWritten).toBe(writes);
  });
});

// Install the selected publication independently on both sides of the test transport.
async function firstReads(publication: CreationJournal) {
  if (publication.phase !== "published") throw new Error("Unpublished owner");
  const { shard } = publication;
  let runs = 0, loads = 0, sends = 0;
  const fn = "notes:get";
  const config = { schema, functions: { [fn]: queryGeneric({
    args: { id: v.id("notes"), scan: v.boolean() },
    handler: (ctx, { id, scan }) => {
      runs++;
      if (scan) {
        try { ctx.db.query("notes").collect(); } catch { /* must stay refused */ }
      }
      return ctx.db.get(id) ?? { gone: id };
    },
  }) } };
  const time = 1_800_000_000_000;
  const id = makeIdMicros(schema.manifest.tables.notes!.idPrefix, time * 1000, seededRandom(23));
  const input = { shard, generation: 1, fn, args: JSON.stringify({ id, scan: false }), time };
  const router = new RangeRouter(async (name, logical) => turn(name, s => {
    loads++;
    expect(logical).toBe(shard);
    const db = new DoSqlDriver(s.storage);
    const map = readPublishedRange(db, s.id.name, publication);
    for (const patch of [{ id: crypto.randomUUID() }, { copy: crypto.randomUUID() }])
      expect(() => readPublishedRange(db, s.id.name, { ...publication, ...patch })).toThrow("Unexpected range publication");
    expect([db.rowsWritten, db.guardRows.rowsWritten]).toEqual([0, 0]);
    return map;
  }), () => time);
  const original = { ...publication };
  const worker = rangeRootQuery(config, fn, original);
  original.copy = crypto.randomUUID();
  const receiver = rangeRootQuery(config, fn, { ...publication });
  const send = (name: string, route: RangeRoute, request: RangeQueryRequest) => turn(name, s => {
    sends++;
    const db = new DoSqlDriver(s.storage);
    try { return receiver.receive(db, s.id.name, route, request, null); }
    finally { expect([db.rowsWritten, db.guardRows.rowsWritten]).toEqual([0, 0]); }
  });
  const forged = { ...input, publication: JSON.stringify(publication) };
  await expect(rangeRootQuery(config, fn).dispatch(router, forged, null, send)).rejects.toThrow("Unexpected publication");
  for (let i = 0; i < 2; i++)
    expect(await worker.dispatch(router, input, null, send)).toEqual({ ok: true, value: JSON.stringify({ gone: id }) });
  expect([runs, loads, sends]).toEqual([2, 1, 2]);
  // Reuse the route after a miss. Only the map may stay cached.
  const name = rangeOwnerName({ shard, owner: 1, generation: 1 });
  const retry = await firstWrites(publication, router, id, time);
  await principalRetries(publication, router, time);
  const found = await worker.dispatch(router, input, null, send);
  if (!found.ok) throw new Error("Refused published read");
  expect(JSON.parse(found.value)).toEqual({ _id: id, _creationTime: time, org: "first", n: { $int64: "2" } });
  expect([runs, loads, sends]).toEqual([3, 1, 3]);
  await expect(worker.dispatch(router, { ...input, args: JSON.stringify({ id, scan: true }) }, null, send))
    .rejects.toThrow("Static range refused scan");
  expect(() => rangeRootQuery(config, fn, { ...publication, phase: "activate" })).toThrow("Expected a published range");
  expect(() => rangeRootQuery(config, fn, { ...publication, schema: "a".repeat(64) })).toThrow("Expected a published range");
  await expect(worker.dispatch(router, { ...input, shard: "org:other" }, null, send)).rejects.toThrow("Wrong published range scope");
  await expect(worker.dispatch(router, input, null, (n, r, q) => send(n, { ...r, version: 2 }, q)))
    .rejects.toThrow("Expected the initial range route");
  for (const patch of [{ id: crypto.randomUUID() }, { copy: crypto.randomUUID() }]) {
    const other = rangeRootQuery(config, fn, { ...publication, ...patch });
    await expect(other.dispatch(router, input, null, send)).rejects.toThrow("Mismatched range query");
  }
  expect(runs).toBe(4);
  await turn(name, s => {
    const db = new DoSqlDriver(s.storage);
    db.transaction(() => {
      const local = JSON.parse(String(db.exec("SELECT v FROM _ember_rt_meta WHERE k = 'range:binding'").rows[0]!.v));
      db.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:binding'", JSON.stringify({ ...local, copy: crypto.randomUUID() }));
    });
  });
  await expect(worker.dispatch(router, input, null, send)).rejects.toThrow("Wrong published range owner");
  expect([runs, loads, sends]).toEqual([4, 1, 8]);
  await expect(retry()).rejects.toThrow("Wrong published range owner");
}

async function firstWrites(publication: CreationJournal, router: RangeRouter, id: string, time: number) {
  let runs = 0, sends = 0, triggers = 0;
  const fn = "notes:increment";
  const notes = (_ctx: unknown, change: { newDoc: { n: bigint } }) => {
    triggers++;
    if (change.newDoc.n === -1n) throw new Error("Rejected by trigger");
  };
  const config = rangeMutationPlan({ ...installed(() => runs++), triggers: { notes } });
  const worker = rangeRootMutation(config, fn, publication);
  const receiver = rangeRootMutation(config, fn, { ...publication });
  const op = { shard: publication.shard, generation: 1, fn, time, seed: 17, mid: "1", clientId: "tab", args: JSON.stringify({ id }) };
  const actor = { subject: "user", claims: { org: "first", rev: 1 } };
  const send = (name: string, route: RangeRoute, request: PublishedMutation, verified = actor, readOnly = false) =>
    turn(name, s => {
      sends++;
      const db = new DoSqlDriver(s.storage);
      try { return receiver.receive(db, s.id.name, route, request, verified); }
      finally { if (readOnly) expect([db.rowsWritten, db.guardRows.rowsWritten]).toEqual([0, 0]); }
    });
  const answer = (n: number) => ({ ok: true, value: JSON.stringify({ n: { $int64: String(n) }, at: time, subject: "user" }) });
  const mutable = { ...op };
  const first = worker.dispatch(router, mutable, actor, async (name, route, request) => {
    expect(await send(name, route, request)).toEqual(answer(1));
    throw new Error("Lost committed mutation");
  });
  mutable.mid = "2";
  await expect(first).rejects.toThrow("Lost committed mutation");
  for (let i = 0; i < 2; i++)
    await expect(worker.dispatch(router, { ...op, mid: "4", args: JSON.stringify({ id, invalid: "trigger" }) }, actor, send))
      .rejects.toThrow("Rejected by trigger");
  await expect(worker.dispatch(router, { ...op, mid: "3", args: JSON.stringify({ id, invalid: "answer" }) }, actor, send))
    .rejects.toThrow("cannot be encoded");
  expect(await worker.dispatch(router, mutable, actor, send)).toEqual(answer(2));
  const fresh = { ...actor, claims: { ...actor.claims, rev: 2 } };
  const retry = () => worker.dispatch(router, op, fresh, (n, r, q) => send(n, r, q, fresh, true));
  expect(await retry()).toEqual(answer(1));
  expect([runs, sends]).toEqual([5, 6]);
  await expect(worker.dispatch(router, op, fresh, (n, r, q) => send(n, r, q, actor, true)))
    .rejects.toThrow("Mismatched published mutation");
  const wrong = { ...actor, claims: { org: "elsewhere", rev: 2 } };
  await expect(worker.dispatch(router, op, wrong, (n, r, q) => send(n, r, q, wrong, true)))
    .rejects.toThrow("runs in the shard");
  await expect(worker.dispatch(router, op, actor, (n, r, q) => send(n, r, { ...q, publication: "" }, actor, true)))
    .rejects.toThrow("Mismatched published mutation");
  await expect(worker.dispatch(router, op, actor, (n, r, q) => send(n, r, { ...q, op: { ...q.op, identity: "other" } }, actor, true)))
    .rejects.toThrow("Mismatched published mutation");
  await expect(worker.dispatch(router, { ...op, generation: 2 }, actor, unused)).rejects.toThrow("Wrong published range scope");
  // The failed encoding ran a trigger before rollback. Neither replay nor refusal runs one.
  expect([runs, triggers, sends]).toEqual([5, 5, 10]);
  return retry;
}

// These calls share one client and mid. A different principal needs its own
// result even when the old spelling would match another caller's exactly.
async function principalRetries(publication: CreationJournal, router: RangeRouter, time: number) {
  const cases: [Identity | null, string][] = [
    [null, "anon"],
    [{ subject: "anon" }, '||[null,"anon"]'],
    [{ subject: "user" }, "user"],
    [{ subject: "user", issuer: "" }, '||["","user"]'],
    [{ subject: "b", issuer: "a" }, "a|b"],
    [{ subject: "a|b" }, '||[null,"a|b"]'],
    [{ subject: "c", issuer: "a|b" }, '||["a|b","c"]'],
    [{ subject: "b|c", issuer: "a" }, '||["a","b|c"]'],
    [{ subject: '||[null,"anon"]' }, '||[null,"||[null,\\"anon\\"]"]'],
  ];
  let runs = 0;
  const fn = "notes:add";
  const config = rangeMutationPlan(installed(() => runs++));
  const worker = rangeRootMutation(config, fn, publication);
  const receiver = rangeRootMutation(config, fn, publication);
  const op = { shard: publication.shard, generation: 1, fn, time, mid: "5", clientId: "tab", args: "{}", seed: 0 };
  const calls = cases.map(([who, key], seed) => async (replay: boolean) => {
    const identity = who && { ...who, claims: { rev: replay ? 2 : 1 } };
    const reply = await worker.dispatch(router, { ...op, seed }, identity, (name, route, request) => turn(name, s => {
      expect(request.op.identity).toBe(key);
      expect(route.token).toBe(mutationHome(op.shard, key, op.clientId, op.mid));
      const db = new DoSqlDriver(s.storage);
      if (replay && who?.issuer === "") {
        // A peer cannot substitute the other caller's old spelling while
        // keeping this delivery's verified identity and publication intact.
        const changed = { ...request, op: { ...request.op, identity: who.subject } };
        expect(() => receiver.receive(db, s.id.name, route, changed, identity)).toThrow("Mismatched published mutation");
      }
      const result = receiver.receive(db, s.id.name, route, request, identity);
      if (replay) expect([db.rowsWritten, db.guardRows.rowsWritten]).toEqual([0, 0]);
      return result;
    }));
    if (!reply.ok || !reply.value) throw new Error("Missing principal result");
    return reply.value;
  });
  const originals: string[] = [];
  for (const call of calls) originals.push(await call(false));
  expect(new Set(originals).size).toBe(cases.length);
  for (const call of calls.reverse()) expect(await call(true)).toBe(originals.pop());
  expect(runs).toBe(cases.length);
  for (const invalid of [{}, { subject: 1 }, { subject: "user", issuer: null }])
    await expect(worker.dispatch(router, op, invalid as Identity, unused)).rejects.toThrow("Invalid range mutation principal");
}

// A matching code alone must never turn a handler error into a route refresh.
const queryErrors = defineErrors({
  WrongRange: { message: "Note locked", data: v.object({ n: v.int64() }), status: 409 },
  WrongShard: { message: "No access" },
  SplitSql: { message: "App collision" },
  ReplyLocked: { message: "Reply locked", data: v.object({ note: v.string() }) },
});

function installed(ran: () => void = unused, reverse = false) {
  const ids = reverse ? { note: v.id("notes"), id: v.id("replies") } : { id: v.id("replies"), note: v.id("notes") };
  const spec = { org: fromAuth("org") };
  return { schema, functions: {
    "notes:increment": mutationGeneric({
      args: { id: v.id("notes"), invalid: v.optional(v.union(v.literal("trigger"), v.literal("answer"))) },
      shard: { org: fromAuth("org") },
      handler: (ctx, { id, invalid }) => {
        ran();
        const row = ctx.db.get(id);
        const n = invalid === "trigger" ? -1n : row ? (row.n as bigint) + 1n : 1n;
        if (row) ctx.db.patch(id, { n });
        else ctx.db.insert("notes", { org: "first", n }, { id: id as GenericId<"notes"> });
        if (invalid === "answer") return new Date() as never;
        return { n, at: ctx.now, subject: ctx.auth.getUserIdentity()?.subject };
      },
    }),
    "notes:add": mutationGeneric({ args: {}, handler: ctx => {
      ran();
      return ctx.db.insert("notes", { org: "first", n: 0n });
    } }),
    "notes:reply": queryGeneric({ shard: spec, args: { note: v.id("notes"), id: v.id("replies") },
      handler(ctx, { note, id }) {
        if (!ctx.db.get(note)) return null;
        return ctx.runQuery(unsafeRef<"query">("replies:locked"), { id });
      } }),
    "replies:locked": queryGeneric({ shard: spec, args: { id: v.id("replies") }, errors: [queryErrors.ReplyLocked],
      handler({ db }, { id }) {
        const child = db.get(id);
        if (!child) return null;
        throw queryErrors.ReplyLocked({ note: String(child.note) });
      } }),
    "replies:read": queryGeneric({ shard: spec, args: { id: v.id("replies") },
      handler: (ctx, { id }) => ctx.db.get(id)?.note ?? null }),
    "replies:add": mutationGeneric({ shard: spec, args: { note: v.id("notes") }, handler: ({ db }, { note }) => {
      const reply = db.insert("replies", { org: "first", note });
      db.delete(note);
      return reply;
    } }),
    "replies:attach": mutationGeneric({ shard: spec, args: { ...ids, fail: v.boolean() },
      handler: ({ db }, { id, note, fail }) => {
        db.patch(id, { note });
        if (fail) throw new Error("Abort reattachment");
        return db.get(id)?.note;
      } }),
    "replies:delete": mutationGeneric({ shard: spec, args: { id: v.id("replies") },
      handler: ({ db }, { id }) => { db.delete(id); return null; } }),
    "notes:read": queryGeneric({ shard: spec, args: { id: v.id("notes") },
      handler: (ctx, { id }) => ctx.db.get(id)?.n ?? null }),
    "notes:locked": queryGeneric({ shard: spec, args: { id: v.id("notes"), mode: v.string() },
      errors: [queryErrors.WrongRange, queryErrors.WrongShard, queryErrors.SplitSql],
      handler(ctx, { id, mode }) {
        const row = ctx.db.get(id);
        if (mode === "collision") throw queryErrors.SplitSql();
        if (mode === "forged") throw new EmberError("SplitSql", "private diagnostic", { operation: "ctx.db.sql" });
        if (mode === "sql" || mode === "scan") {
          try {
            if (mode === "sql") ctx.db.sql`SELECT 1`;
            else ctx.db.query("notes").first();
          } catch { throw queryErrors.WrongShard(); }
        }
        if (mode === "plain") throw new Error("private storage diagnostic");
        if (mode === "empty") throw queryErrors.WrongShard();
        if (mode === "long") throw queryErrors.WrongShard(undefined, { message: "x".repeat(65537) });
        throw queryErrors.WrongRange({ n: row?.n as bigint });
      } }),
    "notes:byTenant": queryGeneric({ shard: { org: "tenant" },
      args: { id: v.id("notes"), tenant: v.string() },
      handler: (ctx, { id }) => ctx.db.get(id)?.n ?? null }),
    "notes:plain": mutationGeneric({ shard: { org: "tenant" }, args: { id: v.id("notes"), tenant: v.string() }, handler: () => 4n }),
    "notes:write": mutationGeneric({ sensitive: true, shard: spec, errors: [queryErrors.WrongRange],
      args: { id: v.id("notes"), sql: v.optional(v.boolean()), fail: v.optional(v.boolean()) }, handler: (ctx, { id, sql, fail }) => {
      const row = ctx.db.get(id);
      const n = row ? (row.n as bigint) + 1n : 1n;
      if (row) ctx.db.patch(id, { n });
      else ctx.db.insert("notes", { org: "first", n }, { id });
      if (fail) throw queryErrors.WrongRange({ n });
      if (sql) {
        try { ctx.sql.exec("SELECT 1"); } catch { return 42n; }
      }
      return n;
    } }),
  } };
}

// Exercise the private RPC on the actual directory and owner just provisioned.
// Only installation uses runInDurableObject. All requests cross workerd stubs.
async function rpcCalls(pin: CreationJournal) {
  if (pin.phase !== "published") throw new Error("Expected a publication");
  const { shard } = pin;
  const version = codeVersionOf(env);
  const directory = rangeDirectoryName(shard), home = rangeOwnerName({ shard, generation: 1, owner: 1 });
  const allowed = { queries: ["notes:read", "replies:read", "notes:byTenant", "notes:locked", "notes:reply", "replies:locked"],
    mutations: ["notes:write", "notes:plain", "replies:add", "replies:attach", "replies:delete"] };
  let app = installed();
  const checks: string[] = [];
  const verified: [string, ...unknown[]][] = [];
  const current = "org:reader:first", renewed = "org:reader:first:refresh";
  let refuse = "";
  const reports: string[] = [];
  let admitShard: AdmitShard | undefined;
  const deploy = (local: CreationJournal, side: string, code = version) => rangeRpc(
    admitShard ? { ...app, app: { admitShard, onError: r => { reports.push(r.code); } } } : app, local, code, allowed, {
    verifier: {
      async verify(token, opts) {
        verified.push([side, opts?.sensitive, opts?.client, !!opts?.waitUntil, opts?.renewal]);
        if (token === "operator") return { subject: "reader", operator: { claim: "staff", value: true } };
        const identity = await input.auth!.verify(token, opts);
        return identity && { ...identity, claims: { ...identity.claims, rev: token === renewed ? 2 : 1 } };
      },
    },
    async admit(identity, access) {
      checks.push(side + ":" + access.fn);
      if (side === "object" && refuse === "throw") throw queryErrors.WrongShard();
      // A policy's local edits cannot change the claims used by the handler.
      if (identity.claims) identity.claims.org = "other";
      return side !== refuse && access.shard === shard;
    },
  });
  expect(() => deploy(pin, "worker", null)).toThrow("Missing range code version");
  const install = (name: string) => runInDurableObject(box(name), (instance, state) => {
    const target = name === directory ? shard : { shard, generation: 1, owner: 1 };
    instance.peer = deploy({ ...pin }, "object").boot(state, env.RANGE_BOX, target);
  });
  for (const name of [directory, home]) await install(name);

  let loads = 0, calls = 0, drop = true, stale = false;
  let staleOnce = false, uncertain = false;
  const attemptsOnWire: PublishedMutation[] = [];
  let change = (call: RangeDelivery) => call;
  const connect = (name: string): RangePeer => ({
    publishedMap(expected) {
      expect(name).toBe(directory);
      loads++;
      return box(name).publishedMap(expected);
    },
    async publishedCall(call) {
      expect(name).toBe(home);
      calls++;
      if (call.kind === "mutation") attemptsOnWire.push(structuredClone(call.request));
      if (uncertain) return { ok: true, value: null };
      if (stale || staleOnce) {
        staleOnce = false;
        return { ok: false, code: "WrongRange" };
      }
      const answer = await box(name).publishedCall(change(call));
      if (call.kind === "mutation" && drop) {
        drop = false;
        // Even an exception with a credential code is ambiguous after delivery.
        throw new EmberError("unauthenticated", "Lost RPC reply");
      }
      return answer;
    },
  });
  const time = 1_800_000_000_000;
  const id = makeIdMicros(schema.manifest.tables.notes!.idPrefix, time * 1000, seededRandom(19));
  const read = { fn: "notes:read", args: JSON.stringify({ id }), time, shard, generation: 1 };
  const edit = { ...read, fn: "notes:write", mid: "11", seed: 42, clientId: "rpc" };
  const plain = (tenant: string) => ({ ...edit, mid: "13", fn: "notes:plain", args: JSON.stringify({ id, tenant }) });
  const answer = (n: number) => ({ ok: true, value: JSON.stringify({ $int64: String(n) }) });
  const worker = deploy(pin, "worker").worker(connect);
  for (const token of [current + "\n", current + "\0", current + "\x7f"])
    await expect(worker.query(read, token)).rejects.toThrow("Unsupported range call");
  expect(verified).toEqual([]);
  await expect(worker.query(read, "org:reader:other")).rejects.toThrow("runs in the shard");
  await expect(worker.mutation(edit, "org:reader:other")).rejects.toThrow("runs in the shard");
  await expect(worker.mutation(plain("other"), current)).rejects.toThrow("runs in the shard");
  await expect(worker.query(read, "operator")).rejects.toThrow("Range call denied");
  await expect(worker.query(read, "expired:reader")).rejects.toThrow("Range call denied");
  await expect(worker.mutation(edit, "unreachable:reader")).rejects.toThrow("lookupSession RPC failed");
  refuse = "worker";
  await expect(worker.query(read, current)).rejects.toThrow("Range call denied");
  refuse = "";
  await expect(worker.query(read, "denied")).rejects.toThrow("Range call denied");
  await expect(worker.mutation({ ...edit, fn: read.fn }, current)).rejects.toThrow("Unsupported range call");
  expect([loads, calls]).toEqual([0, 0]);
  checks.length = verified.length = 0;
  const context = { client: "192.0.2.1", waitUntil: unused, sensitive: true, renewal: { subject: "other", used: true } };
  expect(await worker.query(read, current, context)).toEqual({ ok: true, value: "null" });
  const mutable = { ...edit };
  const first = worker.mutation(mutable, current);
  mutable.mid = "12";
  await expect(first).rejects.toThrow("Lost RPC reply");
  expect(await worker.mutation(mutable, current)).toEqual(answer(2));
  expect(await worker.mutation(edit, renewed)).toEqual(answer(1));
  expect(await worker.query(read, renewed)).toEqual(answer(2));
  expect([loads, calls]).toEqual([1, 5]);
  expect(worker.metrics().mutation).toMatchObject({ calls: 3, loads: 0, ownerCalls: 3, hits: 2 });
  expect(checks).toEqual(["read", "write", "write", "write", "read"].flatMap(fn =>
    ["worker:notes:" + fn, "object:notes:" + fn]));

  expect(verified).toEqual([undefined, true, true, true, undefined].flatMap((sensitive, i) => [
    ["worker", sensitive, i === 0 ? context.client : undefined, i === 0, undefined],
    ["object", sensitive, undefined, true, undefined],
  ]));

  change = call => ({ ...call, codeVersion: "older" });
  await expect(worker.mutation(edit, current)).rejects.toThrow("Wrong range owner deployment");
  change = call => ({ ...call, credential: "denied" });
  await expect(worker.mutation(edit, current)).rejects.toThrow("Range call denied");
  change = call => ({ ...call, credential: renewed });
  await expect(worker.mutation(edit, current)).rejects.toThrow("Mismatched published mutation");
  change = call => ({ ...call, credential: "org:reader:other" });
  await expect(worker.mutation(edit, current)).rejects.toThrow("runs in the shard");
  change = call => call;
  expect(await worker.query(read, current)).toEqual(answer(2));
  expect([loads, calls]).toEqual([1, 10]);
  for (const other of [deploy(pin, "worker", "older"), deploy({ ...pin, copy: crypto.randomUUID() }, "worker")])
    await expect(other.worker(connect).query(read, current)).rejects.toThrow("Wrong range directory deployment");
  expect([loads, calls]).toEqual([3, 10]);

  // Recheck the session, and then policy, even on a retained result.
  change = call => ({ ...call, credential: "unreachable:reader" });
  await expect(worker.mutation(edit, current)).rejects.toThrow("lookupSession RPC failed");
  change = call => {
    probes.revoked.add("reader");
    return call;
  };
  try {
    await expect(worker.mutation(edit, current)).rejects.toThrow("Range call denied");
  } finally {
    probes.revoked.delete("reader");
  }
  change = call => call;
  refuse = "object";
  await expect(worker.mutation(edit, current)).rejects.toThrow("Range call denied");
  refuse = "";
  expect(await worker.mutation(edit, current)).toEqual(answer(1));
  verified.length = 0;
  expect(await worker.mutation(plain("first"), current)).toEqual(answer(4));
  expect(verified).toEqual([
    ["worker", undefined, undefined, false, undefined],
    ["object", undefined, undefined, true, undefined],
  ]);
  expect([loads, calls]).toEqual([3, 15]);

  // A fresh Worker starts cold on a child. The original locator keeps
  // reaching the same outcome after reattachment and after deletion.
  const add = { ...edit, mid: "14", fn: "replies:add", args: JSON.stringify({ note: id }) };
  const made = await worker.mutation(add, current);
  if (!made.ok || !made.value) throw new Error("Expected a generated child");
  const reply: string = JSON.parse(made.value);
  const locator = initialLocator(reply, "child");
  expect(locator).toBe(groupToken(id));
  const next = makeIdMicros(schema.manifest.tables.notes!.idPrefix, time * 1000, seededRandom(20));
  expect(groupToken(next)).not.toBe(locator);
  change = call => {
    const fn = call.kind === "query" ? call.request.fn : call.request.op.fn;
    if (fn.startsWith("replies:")) expect(call.route.token).toBe(locator);
    if (fn === "notes:reply") expect(call.route.token).toBe(groupToken(next));
    return call;
  };
  const cold = deploy(pin, "worker").worker(connect);
  const args = JSON.stringify({ id: reply });
  const parent = () => cold.query({ ...read, fn: "replies:read", args }, current);
  const value = (note: string | null) => ({ ok: true, value: JSON.stringify(note) });
  expect(await parent()).toEqual(value(id));
  expect([loads, calls]).toEqual([4, 17]);
  expect(await cold.mutation({ ...edit, mid: "15", args: JSON.stringify({ id: next }) }, current)).toEqual(answer(1));
  const attach = (fail: boolean) => cold.mutation({ ...edit, fn: "replies:attach", mid: fail ? "16" : "17",
    args: JSON.stringify({ id: reply, note: next, fail }) }, renewed);
  await expect(attach(true)).rejects.toThrow("Abort reattachment");
  expect(await parent()).toEqual(value(id));
  expect(await attach(false)).toEqual(value(next));
  expect(await parent()).toEqual(value(next));

  // Read the reattached child by its original locator and via ctx.runQuery
  // from its new parent. Require the stored parent id in the error.
  for (const [fn, fields] of [["replies:locked", { id: reply }], ["notes:reply", { note: next, id: reply }]] as const) {
    const beforeError = cold.metrics().query;
    const response = await cold.fetch(new Request("https://app.test/api/query", {
      method: "POST", headers: { authorization: "Bearer " + current }, body: JSON.stringify({ fn, args: fields }),
    }), { SHARD: env.SHARD }, createExecutionContext());
    expect(response.status, fn).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: {
      kind: "app", code: "ReplyLocked", message: "Reply locked", data: { note: next },
    } });
    expect(cold.metrics().query).toMatchObject({ ownerCalls: beforeError.ownerCalls + 1,
      hits: beforeError.hits, refreshes: beforeError.refreshes });
  }
  expect(await cold.mutation({ ...edit, mid: "18", fn: "replies:delete", args }, current)).toEqual(value(null));
  expect(await attach(false)).toEqual(value(next));
  expect(await cold.mutation(add, current)).toEqual(made);
  expect(await parent()).toEqual(value(null));
  expect([loads, calls]).toEqual([4, 28]);

  // Both deployments know the same schema and code label. Reverse only
  // the declared ids. A retry now reaches the parent's token.
  const old = app;
  app = installed(unused, true);
  await turn(home, state => checkPreflight(state, env.RANGE_BOX, deploy(pin, "object"), { shard, generation: 1, owner: 1 },
    "Wrong published mutation placement"));
  const changed = deploy(pin, "worker").worker(connect);
  const queued = { ...edit, fn: "replies:attach", mid: "17", args: JSON.stringify({ id: reply, note: next, fail: false }) };
  change = call => {
    expect(call.route.token).toBe(groupToken(next));
    return call;
  };
  await expect(changed.mutation(queued, renewed)).rejects.toThrow("Mismatched published mutation");
  await install(home);
  await expect(changed.mutation(queued, renewed)).rejects.toThrow("Wrong published mutation placement");
  change = call => call;
  await expect(changed.mutation({ ...edit, mid: "19", args: JSON.stringify({ id: next }) }, renewed))
    .rejects.toThrow("Wrong published mutation placement");
  app = old;
  await install(home);
  expect(await attach(false)).toEqual(value(next));
  expect(await worker.query({ ...read, args: JSON.stringify({ id: next }) }, current)).toEqual(answer(1));

  // Resolve before the Worker policy. A missing argument cannot pick a tenant. The
  // receiving object always needs the name, even with a matching credential.
  const implicit = { fn: read.fn, time, generation: 1, args: JSON.stringify({ id: next }) };
  const byArg = (tenant?: unknown) => ({ ...implicit, fn: "notes:byTenant", args: JSON.stringify({ id: next, tenant }) });
  const inferred = deploy(pin, "worker").worker(connect);
  const before = [loads, calls, checks.length];
  for (const args of ["null", "42", '"first"', "false", "[]", '{"$bytes":"AQ=="}'])
    await expect(inferred.query({ ...byArg(), args }, current), args).rejects.toMatchObject({ code: "bad_request" });
  for (const key of [null, ["first"], { key: "first" }])
    await expect(inferred.query(byArg(key), current)).rejects.toMatchObject({ code: "bad_shard" });
  await expect(inferred.query(byArg(), current)).rejects.toThrow("Missing range query shard");
  await expect(inferred.query(byArg("other"), current)).rejects.toThrow("Wrong published range scope");
  await expect(inferred.query({ ...byArg("other"), shard }, current)).rejects.toThrow("runs in the shard");
  await expect(inferred.query(implicit, "good:reader")).rejects.toThrow("Missing range query shard");
  await expect(inferred.query(implicit, "operator")).rejects.toThrow("Range call denied");
  const unbound = { ...edit };
  Reflect.deleteProperty(unbound, "shard");
  await expect(inferred.mutation(unbound, current)).rejects.toThrow("Missing range call shard");
  expect([loads, calls, checks.length]).toEqual(before);

  verified.length = 0;
  const inputByArg = byArg("first");
  const pending = inferred.query(inputByArg, current);
  inputByArg.args = byArg("other").args;
  expect(await pending).toEqual(answer(1));
  expect(await inferred.query(implicit, current)).toEqual(answer(1));
  expect(verified.map(([side]) => side)).toEqual(["worker", "object", "worker", "object"]);
  expect(checks.slice(-4)).toEqual(["worker:notes:byTenant", "object:notes:byTenant", "worker:notes:read", "object:notes:read"]);
  expect(inferred.metrics().query).toMatchObject({ calls: 2, loads: 1, hits: 1, ownerCalls: 2 });
  change = call => {
    const delivery = structuredClone(call);
    expect(Reflect.deleteProperty(delivery.request, "shard")).toBe(true);
    return delivery;
  };
  await expect(inferred.query(implicit, current)).rejects.toThrow("Missing range call shard");
  change = call => ({ ...call, credential: "org:reader:other" });
  await expect(inferred.query(implicit, current)).rejects.toThrow("runs in the shard");
  change = call => call;

  // The app judges the Worker request once, even on replay. The owner
  // repeats its own admission without asking about an invented client.
  const http = (ip?: string) => ({
    request: new Request("https://app.test/api/query", { headers: ip ? { "cf-connecting-ip": ip } : {} }),
    env: { SHARD: env.SHARD, region: "west", EMBER_REPLICAS_LAYOUT: "pull" },
    ctx: createExecutionContext(),
  });
  const seen: (string | null)[] = [];
  const allowedIp = "2001:db8:1:2::3";
  const failure = new EmberError("bad_request", "app unavailable");
  admitShard = async (who, r) => {
    seen.push(r.ip);
    expect(who?.claims?.org).toBe("first");
    if (who?.claims) who.claims.org = "other";
    expect([r.via, r.shard, r.kind, r.key, r.env.region, "EMBER_REPLICAS_LAYOUT" in r.env])
      .toEqual(["http", shard, "org", "first", "west", false]);
    if (r.ip === "192.0.2.1") throw failure;
    if (r.ip === "192.0.2.2") return r.organizationExists("first", { limit: () => false });
    if (!r.ip) expect(r.ipKey).toBe("unknown");
    return r.ip === allowedIp && r.ipKey === "2001:db8:1:2::/64";
  };
  await install(home);
  const guarded = deploy(pin, "worker").worker(connect);
  const traffic = [loads, calls];
  await expect(guarded.query(implicit, current)).rejects.toThrow("Missing range admission context");
  await expect(guarded.query(read, "org:reader:other", http())).rejects.toThrow("runs in the shard");
  expect(seen).toEqual([]);
  await expect(guarded.query(implicit, current, http())).rejects.toMatchObject({ code: "shard_refused" });
  await expect(guarded.query(implicit, current, http("192.0.2.1"))).rejects.toBe(failure);
  await expect(guarded.query(implicit, current, http("192.0.2.2"))).rejects.toBeInstanceOf(AdmissionLimited);
  expect([loads, calls]).toEqual(traffic);
  verified.length = 0;
  const request = http(allowedIp);
  const reading = guarded.query(implicit, current, request);
  request.request.headers.set("cf-connecting-ip", "192.0.2.3");
  expect(await reading).toEqual(answer(1));
  expect(verified).toEqual([["worker", undefined, allowedIp, true, undefined], ["object", undefined, undefined, true, undefined]]);
  await expect(guarded.mutation(edit, renewed, http())).rejects.toMatchObject({ code: "shard_refused" });
  expect(await guarded.mutation(edit, renewed, http(allowedIp))).toEqual(answer(1));
  expect(seen).toEqual([null, "192.0.2.1", "192.0.2.2", allowedIp, null, allowedIp]);
  expect(guarded.metrics().query).toMatchObject({ calls: 1, loads: 1, ownerCalls: 1 });
  expect(guarded.metrics().mutation).toMatchObject({ calls: 1, hits: 1, ownerCalls: 1 });

  const endpoint = "/api/query";
  const argsById = { id: next };
  const envelope = { fn: read.fn, args: argsById };
  const requestQuery = (body: unknown, path = endpoint, token = current, ip = allowedIp) =>
    guarded.fetch(new Request("https://app.test" + path, { method: "POST",
      headers: { "cf-connecting-ip": ip, ...(token && { authorization: "Bearer " + token }) },
      body: JSON.stringify(body) }), { SHARD: env.SHARD, region: "west" }, createExecutionContext());
  const rejected = async (res: Promise<Response> | Response, status: number, code: string) => {
    const reply = await res;
    expect(reply.status).toBe(status);
    const text = await reply.text();
    expect(JSON.parse(text)).toMatchObject({ ok: false, error: { code } });
    expect(text).not.toContain("lookupSession");
    expect(text).not.toContain(failure.message);
    if (status === 503 || status === 429) {
      expect(reply.headers.get("retry-after")).toBe(status === 429 ? "10" : "1");
      expect(reply.headers.get("cache-control")).toBe("no-store");
    }
  };
  const prior = guarded.metrics();
  const raw = (suffix: string, body?: string) => guarded.fetch(new Request("https://app.test" + endpoint + suffix, {
    method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer " + current, "x-ember-shard": shard },
    ...(body !== undefined && { body }),
  }), { SHARD: env.SHARD }, createExecutionContext());
  await rejected(raw(""), 405, "method_not_allowed");
  await rejected(raw("", "{"), 400, "bad_request");
  await rejected(raw("/notes%3AbyTenant?shard=org:other", "{}"), 400, "bad_shard");
  await rejected(raw("", JSON.stringify(envelope)), 400, "bad_request");
  for (const key of ["route", "publication", "generation", "identity", "time", "warm", "resume"])
    await rejected(requestQuery({ ...envelope, [key]: 1 }), 400, "bad_request");
  await rejected(requestQuery({ ...envelope, fn: edit.fn }), 400, "bad_request");
  await rejected(requestQuery({ ...envelope, args: [] }), 400, "bad_request");
  await rejected(requestQuery({ ...envelope, args: {} }), 400, "bad_request");
  await rejected(requestQuery({ ...envelope, shard: "_range:1" }), 400, "bad_shard");
  await rejected(requestQuery({ ...envelope, shard: "org:other" }, endpoint, "denied"), 401, "unauthenticated");
  await rejected(requestQuery({ ...envelope, shard: "org:other" }), 400, "WrongShard");
  await rejected(requestQuery({ ...envelope, shard: "org:other" }, endpoint, "org:reader:other"), 400, "bad_shard");
  await rejected(requestQuery(envelope, endpoint + "/batch"), 404, "not_found");
  await rejected(requestQuery(envelope, "/api/action"), 404, "not_found");
  await rejected(requestQuery(envelope, "/api/mutation"), 400, "bad_request");
  await rejected(requestQuery("x".repeat(1 << 20)), 413, "too_large");
  await rejected(requestQuery(envelope, endpoint, ""), 401, "unauthenticated");
  await rejected(requestQuery(envelope, endpoint, "denied"), 401, "unauthenticated");
  await rejected(requestQuery(envelope, endpoint, "down:reader"), 503, "auth_unavailable");
  await rejected(requestQuery(envelope, endpoint, current, "192.0.2.1"), 503, "unavailable");
  await rejected(requestQuery(envelope, endpoint, current, "192.0.2.2"), 429, "shard_rate_limited");
  await rejected(requestQuery(envelope, endpoint, current, "192.0.2.3"), 403, "shard_refused");
  expect(reports).toEqual(["auth_unavailable", "unavailable"]);
  expect(guarded.metrics()).toEqual(prior);
  const typed = endpoint + "/notes%3AbyTenant";
  await rejected(requestQuery({ ...argsById, tenant: "other" }, typed + "?shard=org:first"), 400, "WrongShard");
  for (const response of [await requestQuery(envelope), await requestQuery({ ...argsById, tenant: "first" }, typed)]) {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, value: { $int64: "1" } });
  }
  expect(guarded.metrics().query).toMatchObject({ hits: 2, ownerCalls: 3 });
  // An owner can refuse after Worker admission. Exercise actual workerd RPC,
  // which does not preserve the class of a thrown error.
  change = call => ({ ...call, credential: "denied" });
  const revoked = await requestQuery(envelope);
  change = call => call;
  refuse = "object";
  const refused = await requestQuery(envelope);
  refuse = "";
  const invalid = await requestQuery({ ...argsById, tenant: { toString: null } }, typed + "?shard=org:first");
  await rejected(revoked, 401, "unauthenticated");
  await rejected(refused, 403, "shard_refused");
  await rejected(invalid, 400, "bad_shard");
  expect(guarded.metrics().query).toMatchObject({ hits: 2, ownerCalls: 5, refreshes: 0 });
  expect(reports).toEqual(["auth_unavailable", "unavailable"]);
  const attempts = seen.length;
  stale = true;
  await rejected(requestQuery(envelope), 503, "unavailable");
  expect(seen.length).toBe(attempts + 1);
  expect(guarded.metrics().query).toMatchObject({ hits: 2, refreshLoads: 1, refreshes: 1, ownerCalls: 7 });
  stale = false;
  const locked = (mode: string) => requestQuery({ fn: "notes:locked", args: { ...argsById, mode } });
  const denied = await locked("typed");
  expect(denied.status).toBe(400);
  expect(denied.headers.has("retry-after")).toBe(false);
  expect(await denied.json()).toEqual({ ok: false, error: {
    code: "WrongRange", kind: "app", message: "Note locked", status: 409, data: { n: { $int64: "1" } },
  } });
  const empty = await locked("empty");
  expect(empty.status).toBe(400);
  expect(await empty.json()).toEqual({ ok: false, error: { code: "WrongShard", kind: "app", message: "No access" } });
  await expect(guarded.query({ ...implicit, fn: "notes:locked", args: JSON.stringify({ ...argsById, mode: "typed" }) }, current, http(allowedIp)))
    .rejects.toMatchObject({ code: "WrongRange", kind: "app", message: "Note locked", status: 409, data: { n: 1n } });
  expect(guarded.metrics().query).toMatchObject({ hits: 2, refreshLoads: 1, refreshes: 1, ownerCalls: 10 });
  expect(reports).toEqual(["auth_unavailable", "unavailable"]);
  const long = await locked("long");
  expect(long.status).toBe(400);
  expect(await long.json()).toEqual({ ok: false, error: { code: "WrongShard", kind: "app", message: "x".repeat(65536) + "…" } });
  for (const [mode, code, operation] of [["sql", "SplitSql", "ctx.db.sql"], ["scan", "RangeCoordinatorRequired", "scan"]] as const) {
    const response = await locked(mode);
    expect(response.status).toBe(400);
    expect(response.headers.has("retry-after")).toBe(false);
    const body = await response.json<{ ok: boolean; error: object }>();
    expect(body).toEqual({ ok: false, error: { code, message: expect.any(String), data: { operation } } });
  }
  const collision = await locked("collision");
  expect(collision.status).toBe(400);
  expect(await collision.json()).toEqual({ ok: false, error: { code: "SplitSql", kind: "app", message: "App collision" } });
  const retained = () => turn(home, ({ storage: { sql } }) => {
    const tables = sql.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_range_results_*' ORDER BY name").toArray();
    expect(tables).toHaveLength(2);
    return tables.map(({ name }) => sql.exec(`SELECT * FROM "${name}" ORDER BY k`).toArray());
  });
  const beforeSql = await retained();
  const blocked = { ...edit, mid: "sql", args: JSON.stringify({ ...argsById, sql: true }) };
  await expect(guarded.mutation(blocked, current, http(allowedIp)))
    .rejects.toMatchObject({ code: "SplitSql", kind: "system", data: { operation: "ctx.sql.exec" } });
  expect(await retained()).toEqual(beforeSql);
  expect(guarded.metrics().mutation).toMatchObject({ calls: 2, ownerCalls: 2, hits: 1, refreshes: 0 });
  expect(await guarded.query(implicit, current, http(allowedIp))).toEqual(answer(1));
  // The same factory outside the admitted read must not disclose hook data.
  const internal = await locked("plain");
  const forged = await locked("forged");
  refuse = "throw";
  const hook = await locked("typed");
  for (const response of [internal, forged, hook]) {
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, error: { code: "internal", message: "internal error" } });
  }
  expect(reports).toEqual(["auth_unavailable", "unavailable", "internal", "internal", "internal"]);
  expect(guarded.metrics().query).toMatchObject({ hits: 3, refreshLoads: 1, refreshes: 1, ownerCalls: 18 });
  refuse = "";

  const write = { fn: edit.fn, args: argsById, shard };
  const postWrite = (body: object, token = current, ip = allowedIp) =>
    guarded.fetch(new Request("https://app.test/api/mutation", { method: "POST",
      headers: { "cf-connecting-ip": ip, authorization: "Bearer " + token },
      body: JSON.stringify(body) }), { SHARD: env.SHARD, region: "west" }, createExecutionContext());
  const beforePost = [loads, calls];
  await rejected(postWrite({ fn: write.fn, args: write.args }), 400, "bad_shard");
  for (const key of ["clientId", "mid", "time", "seed", "identity", "generation"])
    await rejected(postWrite({ ...write, [key]: "injected" }), 400, "bad_request");
  await rejected(postWrite({ ...write, fn: read.fn }), 400, "bad_request");
  await rejected(postWrite({ ...write, args: {} }), 400, "bad_request");
  await rejected(postWrite({ ...write, args: { id: makeConvexId(7, seededRandom(33)) } }), 400, "bad_request");
  await rejected(postWrite({ ...write, fn: "notes:plain", args: { ...argsById, tenant: [] } }), 400, "bad_shard");
  await rejected(postWrite({ ...write, shard: "org:other" }), 400, "WrongShard");
  await rejected(postWrite(write, "denied"), 401, "unauthenticated");
  await rejected(postWrite(write, current, "192.0.2.3"), 403, "shard_refused");
  expect([loads, calls]).toEqual(beforePost);
  refuse = "object";
  await rejected(postWrite(write), 403, "shard_refused");
  refuse = "";
  await rejected(postWrite({ ...write, args: { ...argsById, sql: true } }), 400, "SplitSql");
  const aborted = await postWrite({ ...write, args: { ...argsById, fail: true } });
  expect(aborted.status).toBe(400);
  expect(await aborted.json()).toEqual({ ok: false, error: {
    code: "WrongRange", kind: "app", message: "Note locked", status: 409, data: { n: { $int64: "2" } },
  } });
  expect(await retained()).toEqual(beforeSql);
  expect(await guarded.query(implicit, current, http(allowedIp))).toEqual(answer(1));
  expect(guarded.metrics().mutation).toMatchObject({ calls: 5, ownerCalls: 5, refreshes: 0 });

  verified.length = attemptsOnWire.length = 0;
  const admissions = seen.length;
  staleOnce = true;
  const committed = await postWrite(write);
  expect(committed.status).toBe(200);
  expect(await committed.json()).toEqual({ ok: true, value: { $int64: "2" } });
  expect(seen.length).toBe(admissions + 1);
  expect(verified).toEqual([["worker", true, allowedIp, true, undefined], ["object", true, undefined, true, undefined]]);
  expect(attemptsOnWire).toHaveLength(2);
  expect(attemptsOnWire[0]).toEqual(attemptsOnWire[1]);
  expect(attemptsOnWire[0]!.op.clientId).toBe("");
  drop = true;
  const lost = await postWrite(write);
  expect(await lost.clone().text()).toContain("mutation may have run");
  await rejected(lost, 503, "unavailable");
  expect(attemptsOnWire).toHaveLength(3);
  expect(attemptsOnWire[2]!.op.mid).not.toBe(attemptsOnWire[0]!.op.mid);
  expect(guarded.metrics().mutation).toMatchObject({ calls: 7, ownerCalls: 8, refreshes: 1, refreshLoads: 1 });
  uncertain = true;
  await rejected(postWrite(write), 500, "internal");
  uncertain = false;
  stale = true;
  await rejected(postWrite(write), 503, "unavailable");
  stale = false;
  expect(guarded.metrics().mutation).toMatchObject({ calls: 9, ownerCalls: 11, refreshes: 2, refreshLoads: 2 });
  expect(await guarded.query(implicit, current, http(allowedIp))).toEqual(answer(3));
}

// Only the catalog acknowledgement is synthetic. Install each real directory
// and serving copy independently from the Worker that will address both.
const readFn = "notes:peek", bumpFn = "notes:bump";
const spec = { org: fromAuth("org") };
const multiApp = { schema, functions: {
  [readFn]: queryGeneric({ shard: spec, args: { id: v.id("notes") },
    handler: ({ db, auth }, { id }) => db.get(id)?.n ?? auth.getUserIdentity()!.subject }),
  [bumpFn]: mutationGeneric({ shard: spec, args: { id: v.id("notes"), by: v.int64() },
    handler: ({ db, auth }, { id, by }) => {
      const row = db.get(id);
      const n = row ? (row.n as bigint) + by : by;
      if (row) db.patch(id, { n });
      else db.insert("notes", { org: auth.getUserIdentity()!.claims!.org, n }, { id });
      return n;
    } }),
} };
const multiRpc = (pins: CreationJournal | readonly CreationJournal[]) => rangeRpc(multiApp, pins, "cache-1",
  { queries: [readFn], mutations: [bumpFn] }, {
    verifier: { async verify(token) {
      const [org, subject = "same"] = token.split("/");
      return { subject, claims: { org } };
    } },
    async admit() { return true; },
  });

async function publish(shard: string) {
  const directory = rangeDirectoryName(shard), home = rangeOwnerName({ shard, generation: 1, owner: 1 });
  let journal = await turn(directory, s => {
    const db = new DoSqlDriver(s.storage);
    const claim = beginCreation(db, s.id.name, shard, schema.manifest.version);
    return acknowledgeCreation(db, s.id.name, { ...claim, ok: true, kind: "claimed" });
  });
  for (const phase of ["stage", "activate"]) {
    expect(journal.phase).toBe(phase);
    const ack = await turn(home, s => initialOwnerTurn(new DoSqlDriver(s.storage), s.id.name, multiApp, journal));
    journal = await turn(directory, s => acknowledgeCreation(new DoSqlDriver(s.storage), s.id.name, ack));
  }
  const boot = rangeBoot(() => [multiRpc(journal)]);
  for (const name of [directory, home]) await runInDurableObject(box(name), (instance, state) => {
    instance.peer = boot(state, env.RANGE_BOX);
  });
  return journal;
}

const at = 1_800_000_000_000;
const sharedId = makeIdMicros(schema.manifest.tables.notes!.idPrefix, at * 1000, seededRandom(42));
const peek = (shard: string) => ({ shard, generation: 1, time: at, fn: readFn, args: JSON.stringify({ id: sharedId }) });

it("checks every configured tenant and rejects mixed publications, code and method lists", async () => {
  const a = await publish("org:inspect-a"), b = await publish("org:inspect-b");
  if (b.phase !== "published") throw new Error("Missing publication");
  const first = multiRpc(a), last = multiRpc(b);
  const installed = multiRpc([a, b]);
  const inspect = () => inspectRangeDeployment(installed.installations(), env.RANGE_BOX);
  expect(await inspect()).toBe(4);
  const all = (candidate: typeof last) => inspectRangeDeployment([first, candidate], env.RANGE_BOX);
  expect(await all(last)).toBe(4);
  const auth = { verifier: { verify: unused }, admit: unused };
  const allowed = { queries: [readFn], mutations: [bumpFn] };
  for (const candidate of [
    multiRpc({ ...b, copy: crypto.randomUUID() }),
    rangeRpc(multiApp, b, "cache-2", allowed, auth),
    rangeRpc(multiApp, b, "cache-1", { ...allowed, queries: [] }, auth),
    rangeRpc(multiApp, b, "cache-1", { ...allowed, mutations: [] }, auth),
  ]) await expect(all(candidate)).rejects.toThrow("Wrong range inspection reply");

  const noCalls = { idFromName: (key: string) => env.RANGE_BOX.idFromName(key), get: unused };
  await expect(inspectRangeDeployment([], noCalls)).rejects.toThrow("Empty range deployment");
  await expect(inspectRangeDeployment([first, last, last], noCalls)).rejects.toThrow("Conflicting range object roles");

  // A warm role cannot reuse a previous pass after losing part of its store.
  await turn(rangeOwnerName({ shard: b.shard, generation: 1, owner: 1 }), state => {
    state.storage.sql.exec("DROP INDEX _ember_range_token_notes");
  });
  await expect(all(last)).rejects.toThrow("Missing or incompatible range storage for notes");
  await expect(inspect()).rejects.toThrow("Missing or incompatible range storage for notes");
});

it("preflights the exact publication on each physical role without writing", async () => {
  const shard = "org:preflight", pin = await publish(shard);
  if (pin.phase !== "published") throw new Error("Missing publication");
  const owner = { shard, generation: 1, owner: 1 };
  const candidate = multiRpc(pin), other = multiRpc({ ...pin, copy: crypto.randomUUID() });
  await turn(rangeDirectoryName(shard), state => {
    checkPreflight(state, env.RANGE_BOX, candidate, shard);
    checkPreflight(state, env.RANGE_BOX, other, shard, "Unexpected range publication");
    expect(() => candidate.preflight(state, env.RANGE_BOX, owner)).toThrow("Wrong range object identity");
    state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'range:head'");
    checkPreflight(state, env.RANGE_BOX, candidate, shard, "Inconsistent initial range map");
  });
  await turn(rangeOwnerName(owner), state => {
    checkPreflight(state, env.RANGE_BOX, candidate, owner);
    checkPreflight(state, env.RANGE_BOX, other, owner, "Wrong published range owner");
    expect(() => candidate.preflight(state, env.NO_SYNC_BOX, owner)).toThrow("Wrong range object identity");
    state.storage.sql.exec("DROP INDEX _ember_range_token_notes");
    checkPreflight(state, env.RANGE_BOX, candidate, owner, "Missing or incompatible range storage for notes");
  });
});

it("refuses to repair a missing outcome generation during preflight", async () => {
  const shard = "org:preflight-results", candidate = multiRpc(await publish(shard));
  const owner = { shard, generation: 1, owner: 1 };
  await turn(rangeOwnerName(owner), state => {
    const sql = state.storage.sql;
    const { name } = sql.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_range_results_*' LIMIT 1").one();
    if (typeof name !== "string" || !/^_ember_range_results_[0-9]+$/.test(name)) throw new Error("Missing staged results");
    sql.exec("DROP TABLE " + name);
    checkPreflight(state, env.RANGE_BOX, candidate, owner, "Invalid outcome generations");
  });
});

it("binds the installed role to the namespace and uses logical hints for directory and owner calls", async () => {
  const shard = "org:bound";
  const directory = rangeDirectoryName(shard), target = { shard, generation: 1, owner: 1 };
  const name = rangeOwnerName(target);
  const pin = await publish(shard);
  const deployment = multiRpc(pin);
  const calls: unknown[] = [];
  const ns: RangeNamespace = {
    idFromName: name => env.RANGE_BOX.idFromName(name),
    get(id, options) {
      calls.push([id.name, options?.locationHint]);
      return env.RANGE_BOX.get(id, options);
    },
  };
  const context = { SHARD: env.SHARD, EMBER_LOCATION_HINT: "weur" };
  const client = deployment.boundWorker(context, ns);
  for (const who of ["alex", "sam"])
    expect(await client.query(peek(shard), "bound/" + who)).toEqual({ ok: true, value: JSON.stringify(who) });
  expect(calls).toEqual([[directory, "weur"], [name, "weur"], [name, "weur"]]);
  const manifest = defineSchema({ shards: { org: defineShard({ key: v.string(), locationHint: "sam" }) }, tables: {} }).manifest;
  rangeStub(context, manifest, ns, shard, directory);
  rangeStub(context, manifest, ns, target, name);
  expect(calls.slice(3)).toEqual([[directory, "sam"], [name, "sam"]]);
  expect(() => rangeStub(context, manifest, ns, target, directory)).toThrow("Wrong range stub destination");
  expect(() => rangeStub(context, manifest, ns, "global:main", directory)).toThrow("Invalid logical shard");
  expect(calls).toHaveLength(5);

  const unnamed = env.RANGE_BOX.idFromString(env.RANGE_BOX.idFromName(name).toString());
  expect(unnamed.name).toBeUndefined();
  expect(checkedRangeName(ns, unnamed, target)).toBe(name);
  await turn(name, async state => {
    expect(() => deployment.boot(state, env.NO_SYNC_BOX, target)).toThrow("Wrong range object identity");
    expect(() => deployment.boot(state, ns, shard)).toThrow("Wrong range object identity");
    expect(() => deployment.boot(state, ns, { ...target, owner: 2 })).toThrow("Unknown range owner");
    expect(() => deployment.boot(state, ns, { ...target, generation: 2 })).toThrow("Wrong published range scope");
    const owner = deployment.boot(state, ns, target);
    await expect(owner.publishedMap({ codeVersion: "unused", publication: "" })).rejects.toThrow("Expected range directory");
  });
  await turn(directory, async state => {
    const peer = deployment.boot(state, ns, shard);
    await expect(peer.publishedCall({ codeVersion: "unused", credential: "unused", kind: "query",
      route: { ...target, lo: 0, hi: 65536, epoch: 1, version: 1, token: 0 },
      request: { ...peek(shard), identity: "" } })).rejects.toThrow("Expected range owner");
  });
});

it("indexes complete installations by namespace and physical id before serving any role", async () => {
  const a = await publish("org:left"), b = await publish("org:right");
  if (a.phase !== "published" || b.phase !== "published") throw new Error("Missing publication");
  const deployments = multiRpc([a, b]).installations();
  let installs = 0;
  const boot = rangeBoot(() => { installs++; return deployments; });
  const first = rangeDirectoryName(a.shard);
  await turn(first, async state => {
    expect(() => rangeBoot(() => [])(state, env.RANGE_BOX)).toThrow("Empty range deployment");
    // The target is in the registry and matches the physical id, but belongs to the first installation.
    expect(() => deployments[1]!.boot(state, env.RANGE_BOX, a.shard)).toThrow("Wrong range receiver");
    expect(() => rangeBoot(() => [multiRpc([a, b])])(state, env.RANGE_BOX)).toThrow("one range publication");
    const conflict = rangeBoot(() => [...deployments, multiRpc({ ...b, copy: crypto.randomUUID() })]);
    // A failure at the end must not leave the first role in a partial index.
    for (let i = 0; i < 2; i++) expect(() => conflict(state, env.RANGE_BOX)).toThrow("Conflicting range object roles");
    const peer = boot(state, env.RANGE_BOX);
    expect((await peer.publishedMap({ codeVersion: "cache-1", publication: JSON.stringify(a) })).shard).toBe(a.shard);
    expect(() => boot(state, env.NO_SYNC_BOX)).toThrow("Unconfigured range object");
    expect(installs).toBe(2);
  });
  deployments.length = 0;
  await turn(rangeDirectoryName(b.shard), async state => {
    const peer = boot(state, env.RANGE_BOX);
    expect((await peer.publishedMap({ codeVersion: "cache-1", publication: JSON.stringify(b) })).shard).toBe(b.shard);
    await expect(peer.publishedMap({ codeVersion: "cache-1", publication: JSON.stringify(a) }))
      .rejects.toThrow("Wrong range directory deployment");
  });
  await turn(rangeDirectoryName("org:unconfigured"), state => {
    expect(() => boot(state, env.RANGE_BOX)).toThrow("Unconfigured range object");
    expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember*'").toArray()).toEqual([]);
  });
  expect(installs).toBe(2);
});

it("stops before a new turn can clear evidence of a partial write on a range", async () => {
  const shard = "org:interrupted", pin = await publish(shard);
  const boot = rangeBoot(() => [multiRpc(pin)]);
  await turn(rangeDirectoryName(shard), state => {
    boot(state, env.RANGE_BOX);
    const sql = state.storage.sql;
    // Reproduce a stored open guard without leaving a deferred key violation at commit.
    sql.exec("INSERT INTO _ember_never(id) VALUES (1)");
    sql.exec("UPDATE _ember_guard SET open = 1 WHERE one = 1");
    checkPreflight(state, env.RANGE_BOX, multiRpc(pin), shard, "saved halfway");
    expect(() => multiRpc(pin).boot(state, env.RANGE_BOX, shard)).toThrow(/saved halfway/);
    expect(() => boot(state, env.RANGE_BOX)).toThrow(/saved halfway/);
    expect(sql.exec("SELECT open FROM _ember_guard WHERE one = 1").one().open).toBe(1);
  });
});

it("shares a Worker across tenants without sharing their publication, calls or results", async () => {
  const a = await publish("org:east"), b = await publish("org:west");
  if (a.phase !== "published" || b.phase !== "published") throw new Error("Expected two publications");
  const input = [{ ...a }, { ...b }];
  const deployment = multiRpc(input);
  input[0]!.copy = crypto.randomUUID();
  input.pop();
  expect(() => multiRpc([])).toThrow("Empty range installation");
  expect(() => multiRpc([a, a])).toThrow("Duplicate range publication");
  expect(() => multiRpc([a, { ...a, copy: b.copy }])).toThrow("Duplicate range publication");
  expect(() => multiRpc([a, { ...b, shard: "global:main" }])).toThrow("Invalid logical shard");
  expect(() => multiRpc([a, { ...b, phase: "activate" }])).toThrow("Expected a published range");
  expect(() => multiRpc([a, { ...b, schema: "b".repeat(64) }])).toThrow("Expected a published range");
  await turn(rangeDirectoryName(a.shard), s => {
    expect(() => deployment.object(new DoSqlDriver(s.storage), s.id.name)).toThrow("one range publication");
  });
  const loads: string[] = [], sends: string[] = [];
  let refuseOnce = false;
  const connect = (name: string): RangePeer => ({
    publishedMap(version) {
      loads.push(name);
      return box(name).publishedMap(version);
    },
    publishedCall(call) {
      sends.push(name);
      if (refuseOnce) {
        refuseOnce = false;
        return Promise.resolve({ ok: false, code: "WrongRange" });
      }
      return box(name).publishedCall(call);
    },
  });
  const client = deployment.worker(connect);
  await expect(client.query(peek("org:gone"), "gone")).rejects.toThrow("Wrong published range scope");
  await expect(client.query(peek(a.shard), "west")).rejects.toThrow("runs in the shard");
  expect([loads, sends]).toEqual([[], []]);
  // The two cold east reads share only the directory lookup. On a miss
  // this handler echoes its own verified subject.
  const missing = (who: string) => ({ ok: true, value: JSON.stringify(who) });
  expect(await Promise.all([client.query(peek(a.shard), "east/alex"), client.query(peek(b.shard), "west"),
    client.query(peek(a.shard), "east/sam")])).toEqual([missing("alex"), missing("same"), missing("sam")]);
  expect(loads.sort()).toEqual([rangeDirectoryName(a.shard), rangeDirectoryName(b.shard)]);
  const bump = (shard: string, by: string) => ({ ...peek(shard), fn: bumpFn, clientId: "shared", mid: "1", seed: 42,
    args: JSON.stringify({ id: sharedId, by: { $int64: by } }) });
  const result = (n: string) => ({ ok: true, value: JSON.stringify({ $int64: n }) });
  for (const [org, by] of [["east", "1"], ["west", "2"]] as const) {
    const shard = "org:" + org;
    const op = bump(shard, by);
    expect(await client.mutation(op, org)).toEqual(result(by));
    expect(await client.mutation(op, org)).toEqual(result(by));
    expect(await client.query(peek(shard), org)).toEqual(result(by));
  }
  expect([loads.length, sends.length]).toEqual([2, 9]);
  const totals = client.metrics();
  expect(totals).toEqual({
    query: { calls: 5, loads: 2, joins: 1, hits: 2, refreshes: 0, refreshLoads: 0, lastRanges: 1, ownerCalls: 5 },
    mutation: { calls: 4, loads: 0, joins: 0, hits: 4, refreshes: 0, refreshLoads: 0, lastRanges: 1, ownerCalls: 4 },
  });
  totals.query.hits = 999;
  // A new installation must recheck even a publication with the same logical name.
  const replaced = multiRpc([{ ...a, copy: crypto.randomUUID() }, b]).worker(connect);
  await expect(replaced.query(peek(a.shard), "east")).rejects.toThrow("Wrong range directory deployment");
  expect(await client.query(peek(a.shard), "east")).toEqual(result("1"));
  expect([loads.length, sends.length]).toEqual([3, 10]);
  expect(client.metrics().query.hits).toBe(3);
  expect(replaced.metrics().query).toEqual({ calls: 1, loads: 1, joins: 0, hits: 0, refreshes: 0, refreshLoads: 0,
    lastRanges: null, ownerCalls: 0 });

  // Inject a pre-execution refusal on a resident route. A retained answer
  // on the second attempt costs two owner calls and cannot earn a hit.
  refuseOnce = true;
  expect(await client.mutation(bump(b.shard, "2"), "west")).toEqual(result("2"));
  expect([loads.length, sends.length]).toEqual([4, 12]);
  expect(client.metrics().mutation).toEqual({ calls: 5, loads: 0, joins: 0, hits: 4, refreshes: 1,
    refreshLoads: 1, lastRanges: 1, ownerCalls: 6 });
  expect(client.metrics().query.refreshes).toBe(0);
});

it("evicts only the least recently used directory map after 256 tenants", async () => {
  const pins = Array.from({ length: 257 }, (_, i) => ({ shard: "org:" + i, schema: schema.manifest.version,
    plan: "single-v1", phase: "published", id: crypto.randomUUID(), copy: crypto.randomUUID() } as const));
  const loads: string[] = [];
  const client = multiRpc(pins).worker(name => ({
    async publishedMap({ publication }) {
      const { shard } = JSON.parse(publication);
      expect(name).toBe(rangeDirectoryName(shard));
      loads.push(shard);
      return { shard, generation: 1, version: 1, entries: [{ lo: 0, hi: 65536, owner: 1, epoch: 1 }] };
    },
    async publishedCall({ route }) {
      expect(name).toBe(rangeOwnerName(route));
      return { ok: true, value: route.shard };
    },
  }));
  const ask = async (i: number) => {
    const { shard } = pins[i]!;
    expect(await client.query(peek(shard), String(i))).toEqual({ ok: true, value: shard });
  };
  for (let i = 0; i < 256; i++) await ask(i);
  expect(loads).toEqual(pins.slice(0, 256).map(p => p.shard));
  loads.length = 0;
  for (const i of [0, 256, 0, 1, 1]) await ask(i);
  expect(loads).toEqual(["org:256", "org:1"]);
});

// One real adopted bucket with a published tenant. Other buckets supply
// explicit empty pages so the caller has to visit them too.
async function checkInventory(c: DirBucket, scope: CatalogScope, publication: CreationJournal, id: string) {
  const { bucket: b, n } = scope;
  const pins = Array.from({ length: n }, (_, bucket) =>
    bucket === b ? scope : { ...scope, bucket, storage: crypto.randomUUID() });
  const installed = multiRpc(publication);
  const find = (prefix: string) => {
    for (let i = 0; i < 4096; i++) if (bucketOf(prefix + i, n) === b) return prefix + i;
    throw new Error("Missing bucket fixture");
  };
  // Place the split claim after a complete ordinary page. The last
  // ordinary key on that page contains NUL, so it must round-trip as a cursor.
  const names = Array.from({ length: 127 }, (_, i) => find("org:a" + i + ":"));
  const cursor = find("org:b\0");
  names.push(cursor, find("org:\ue000"), find("org:😀"));
  expect(await c.import({ ...record, p: DIR_PROTOCOL, b, rows: names.map(shard => ({ shard, registeredAt: 1 })) }))
    .toMatchObject({ ok: true, inserted: 130 });
  const seen: [number, string | null][] = [];
  const read: ReadInventory = async (pin, after) => {
    seen.push([pin.bucket, after]);
    return pin.bucket === b ? c.rangeInventory(pin, after) : { root: id, held: false, scope: pin, after, rows: [] };
  };
  const authority = { id, read: (kind: string) => root(async r => r.rangeOccupancy(kind)) };
  const inspect = (input: readonly CatalogScope[], page: ReadInventory, source = authority) =>
    installed.inspectCatalog(input, page, source);
  const exec = vi.spyOn(c.db.sql, "exec");
  try {
    await expect(inspect(pins.slice(1), unused)).rejects.toThrow("Incomplete range inventory");
    await expect(inspect([...pins, scope], unused)).rejects.toThrow("Duplicate range inventory");
    expect(await inspect(pins, read)).toEqual({ split: 1, ordinary: 130, pages: n + 1 });
    expect(seen).toEqual(pins.flatMap(p => p.bucket === b ? [[b, null], [b, cursor]] : [[p.bucket, null]]));
    // The installed tenant matches, but another enrolled kind has a split
    // claim for a name the Worker never installed. Supply its pages explicitly.
    const extra = pins.map(pin => ({ ...pin, kind: "project" }));
    const orphan = { plan: "single-v1", shard: find("project:omitted"), schema: scope.schema, id: crypto.randomUUID() } as const;
    const both = [...pins, ...extra];
    const project = { id, read: async (kind: string) => kind === "project"
      ? { id, kind, record, buckets: [b] } : authority.read(kind) };
    await expect(inspect(extra, unused)).rejects.toThrow("Missing range inventory kind");
    await expect(inspect(both, async (pin, after) => pin.kind === "project"
      ? { root: id, held: pin.bucket === b, scope: pin, after, rows: pin.bucket === b ? [orphan] : [] }
      : read(pin, after), project)).rejects.toThrow("Unexpected range catalog claim");
    const stale = { ...scope, storage: crypto.randomUUID() };
    await expect(inspect([...extra, ...pins.map(pin => pin.bucket === b ? stale : pin)], unused))
      .rejects.toThrow("Incompatible range inventory scope");
    expect(() => c.rangeInventory(stale, cursor)).toThrow("Wrong range inventory scope");
    await expect(inspect(pins, async (pin, after) =>
      after ? { ...await read(pin, after), scope: stale } : read(pin, after))).rejects.toThrow("Wrong range inventory page");
    await expect(inspect(pins, async (pin, after) =>
      after ? c.rangeInventory(pin, null) : read(pin, after))).rejects.toThrow("Wrong range inventory page");
    await expect(inspect(pins, async (pin, after) => {
      const page = await read(pin, after);
      if (after) page.rows.reverse();
      return page;
    })).rejects.toThrow("Unexpected range inventory order");
    await expect(multiRpc({ ...publication, id: crypto.randomUUID() }).inspectCatalog(pins, read, authority))
      .rejects.toThrow("Unexpected range catalog claim");
    await expect(multiRpc([publication, { ...publication, shard: names[0]! }]).inspectCatalog(pins, read, authority))
      .rejects.toThrow("Missing range catalog claim");
    await expect(inspect(pins, async (pin, after) => after
      ? { ...await read(pin, after), rows: [], held: false } : read(pin, after))).rejects.toThrow("Wrong range inventory bucket evidence");
    const current = await authority.read("org");
    expect(current).toEqual({ id, kind: "org", record, buckets: [b] });
    const empty = (b + 1) % n;
    const snapshot = (change: Partial<typeof current>) => ({ id, read: async () => ({ ...current, ...change }) });
    for (const change of [{ kind: "another" }, { id: crypto.randomUUID() }, { record: { ...record, n: 32 } }])
      await expect(inspect(pins, unused, snapshot(change))).rejects.toThrow("Wrong range inventory root");
    for (const buckets of [[b, b], [-1], [n], [0.5]])
      await expect(inspect(pins, unused, snapshot({ buckets }))).rejects.toThrow("Invalid range occupancy");
    expect(await inspect(pins, read, snapshot({ buckets: [b, empty] }))).toEqual({ split: 1, ordinary: 130, pages: n + 1 });
    await expect(inspect(pins, async (pin, after) => pin.bucket === empty
      ? { ...await read(pin, after), held: true } : read(pin, after))).rejects.toThrow("Missing range root occupancy");
    await expect(inspect(pins, async (pin, after) => after
      ? { ...await read(pin, after), root: "old" } : read(pin, after))).rejects.toThrow("Wrong range inventory bucket evidence");
    expect(exec).toHaveBeenCalled();
    for (const result of exec.mock.results) if (result.type === "return") expect(result.value.rowsWritten).toBe(0);
  } finally {
    exec.mockRestore();
  }
  // Lose only the root entry. Inspection must neither repair it nor
  // accept a local hold that readers can no longer discover.
  await root(async r => r.db.transaction(() => r.db.sql.exec(
    "DELETE FROM _ember_dir_occupancy WHERE ns = 'shards' AND grp = 'org'").toArray()));
  await expect(inspect(pins, read)).rejects.toThrow("Missing range root occupancy");
  expect((await authority.read("org")).buckets).toEqual([]);
  expect(await root(async r => r.repair([{ b, pairs: [["shards", "org"]] }])))
    .toEqual({ ok: true, missing: [["shards", "org", b]] });
  expect(await inspect(pins, read)).toEqual({ split: 1, ordinary: 130, pages: n + 1 });
  // Commit the damage first. Inspecting it inside the write transaction
  // would only test the open guard.
  c.db.transaction(() => c.db.sql.exec("DELETE FROM _ember_range_reservations WHERE key = 'first'"));
  await expect(inspect(pins, read)).rejects.toThrow("Incomplete range inventory records");
}

it("reads only a decided, clean, open inventory root and never runs its boot check", async () => {
  await root(async r => {
    expect(() => r.rangeOccupancy("org")).toThrow("Uncertain range inventory root");
    expect(r.status()).toEqual({ root: "none" });
    expect(await r.adopt({ record })).toMatchObject({ ok: true });
    const exec = vi.spyOn(r.db.sql, "exec");
    try {
      expect(r.rangeOccupancy("org").buckets).toEqual([]);
      expect(exec).toHaveBeenCalled();
      for (const result of exec.mock.results) if (result.type === "return") expect(result.value.rowsWritten).toBe(0);
    } finally {
      exec.mockRestore();
    }
    for (const [key, value] of [["boot_check", "pending"], ["dir_state", "closed"], ["dir_mismatch", "{}"], ["reset_loss", "{}"],
      ["evidence_loss", "{}"], ["loss_since", "1"], ["restores_lost", "1"], ["rebuild_owed", "1"]] as const) {
      r.db.transaction(() => r.db.sql.exec("INSERT OR REPLACE INTO _ember_rt_meta (k, v) VALUES (?, ?)", key, value));
      expect(() => r.rangeOccupancy("org"), key).toThrow("Uncertain range inventory root");
      r.db.transaction(() => r.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = ?", key));
      if (key === "boot_check") r.db.transaction(() => r.db.sql.exec("INSERT INTO _ember_rt_meta VALUES ('boot_check','done')"));
      expect(r.rangeOccupancy("org").buckets).toEqual([]);
    }
  }, false, "inventory-root");
});
