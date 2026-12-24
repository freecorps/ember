// The builds of global indexes (docs/design/routing.md §3.7, #248 slice 2c1): the registry's numbers, the deploy lock that ends
// by itself, and the walk that ends with `ready`. Against the fake Cloudflare account and its node:sqlite D1, with a Worker
// whose index buckets are the engine's own (`GidxBucket`) and whose shards say what each test makes them say.
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { GIDX_BUCKET_DDL, GidxBucket } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { DeployLease, LEASE_MS } from "../src/deploy-lease.ts";
import { DirectoryLock } from "../src/directory-registry.ts";
import { type BuildRun, finishBuilds, type GidxArmAnswer, type IndexBuild, liveVersions, readBuilds, recordRemoval, removeIndexes, startBuilds, withdrawReady } from "../src/global-indexes.ts";
import { D1Registry } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";

const N = 128;
const WORKER = "ember-chat-prod";
const BASE = `https://${WORKER}.acme.workers.dev`;
const A = { id: "a".repeat(16), name: "orders.by_ref" };
const B = { id: "b".repeat(16), name: "users.by_email" };
const START = Date.UTC(2026, 11, 1);
const seconds = START / 1000;

async function world() {
  const clock = { now: START };
  const cf = fakeAccount({ versions: true, d1Now: () => clock.now });
  const registry = await D1Registry.open(cf.client);
  const exec = (sql: string, ...p: unknown[]) => registry.exec(sql, ...p);
  await exec("INSERT INTO environments (project, env, worker, created_at, updated_at) VALUES ('chat', 'prod', ?, 0, 0)", WORKER);
  cf.workers.add(WORKER);
  const buckets = new Map<number, GidxBucket>();
  const rows = new Map<number, ReturnType<typeof createNodeSqliteDriver>>();
  const bucket = (b: number) => {
    if (!buckets.has(b)) {
      const driver = createNodeSqliteDriver();
      for (const ddl of GIDX_BUCKET_DDL) driver.exec(ddl);
      rows.set(b, driver);
      buckets.set(b, new GidxBucket(driver));
    }
    return buckets.get(b)!;
  };
  const live = {
    /** What a shard is done with; `others`: the shards not named. */
    done: {} as Record<string, () => Partial<GidxArmAnswer> | Response>, others: (): Partial<GidxArmAnswer> => ({ done: {} }),
    asked: [] as string[], calls: [] as Array<Record<string, any>>,
    /** Buckets that do not answer, and how many more calls of `buckets` fail as a whole. */
    dead: new Set<number>(), down: 0,
    /** The check value of the live version's directory secret. */
    check: "check",
    api: {} as Record<string, () => unknown>, features: [] as string[],
    /** Before a call of `buckets` is applied. */
    before: null as null | ((body: Record<string, any>) => void),
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.slice("/api/_ember/".length);
    if (path === "capabilities") return Response.json({ ok: true, features: live.features, directory: { protocol: 1 } });
    if (live.api[path]) return Response.json(live.api[path]());
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (path === "directory/arm") {
      live.asked.push(body.shard);
      const a = (live.done[body.shard] ?? live.others)();
      return a instanceof Response ? a : Response.json({ ok: true, shard: body.shard, done: {}, refused: null, ...a });
    }
    if (path !== "directory/buckets") return Response.json({ ok: false }, { status: 404 });
    live.calls.push(body);
    live.before?.(body);
    if (live.down > 0) return live.down--, Response.json({ ok: false, error: { code: "Unavailable", message: "busy" } }, { status: 503 });
    const { from, limit, ops } = body;
    const end = Math.min(N, from + limit);
    const answer = (b: number) => {
      if (live.dead.has(b)) return { b, error: `index bucket ${b}: no answer` };
      const x = bucket(b);
      const run = (o: any) => o.op === "announce" ? x.announce(o.index, o.build, live.check, o.since) : o.op === "ready" ? x.ready(o.index, o.build, o.incs[b - from], live.check) : o.op === "remove" ? x.remove(o.index, o.upTo) : (x.withdraw(o.index), true);
      return { b, answers: ops.map(run), busy: x.erasing() };
    };
    return Response.json({ ok: true, n: N, incarnation: "i1", check: live.check, indexes: [], buckets: Array.from({ length: end - from }, (_, i) => answer(from + i)), next: end < N ? end : null });
  }) as typeof fetch;
  const target = { url: BASE, adminToken: "admin", fetch: fetchImpl };
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); clock.now += ms; };
  const now = () => clock.now;
  const lines: string[] = [];
  /** A deployment of versions that name `builds`. */
  const goLive = (...versions: Array<Record<string, number> | null>) =>
    cf.deployNow(WORKER, versions.map((v) => ({ version_id: cf.addVersion(WORKER, v ? [{ type: "plain_text", name: "EMBER_GIDX", text: JSON.stringify(v) }] : []), percentage: 100 / versions.length })));
  const lease = (by = "deploy") => DeployLease.acquire(exec, "chat", "prod", by, now);
  const start = async (...indexes: Array<{ id: string; name: string; above?: number }>): Promise<IndexBuild[]> => {
    const l = await lease();
    try {
      return await startBuilds({ exec, lease: l, target, sleep, indexes });
    } finally {
      await l.release();
    }
  };
  const remove = async (index: typeof A) => {
    const l = await lease();
    const n = await recordRemoval(exec, l, index);
    await l.release();
    return n;
  };
  const finish = (builds: IndexBuild[], o: Partial<BuildRun> = {}) => {
    live.asked.length = live.calls.length = 0;
    return finishBuilds({ exec, project: "chat", env: "prod", target, sleep, now, builds, live: () => liveVersions(cf.client, WORKER), log: (l) => lines.push(l), ...o });
  };
  const shards = async (...names: string[]) => {
    for (const s of names) await exec("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES ('chat', 'prod', ?, 'room', ?, 0)", s, s.slice(5));
  };
  /** The buckets in which `index` is ready for `build`. */
  const ready = (index: string, build: number) => [...rows.values()].filter((d) => d.exec("SELECT 1 FROM _ember_gidx_indexes WHERE index_id = ? AND ready = ?", index, build).rows.length).length;
  /** The bucket is emptied (its Durable Object was reset). */
  const lose = (b: number) => void (buckets.delete(b), rows.delete(b));
  const record = async (index = A) => (await readBuilds(exec, "chat", "prod")).get(index.id)!;
  return { clock, cf, exec, live, target, sleep, now, waits, lines, goLive, lease, start, remove, finish, shards, ready, lose, bucket, record };
}
const map = (builds: IndexBuild[]) => Object.fromEntries(builds.map((b) => [b.id, b.build]));
/** One build of A whose version is live and whose shards are done with it. */
async function building(...names: string[]) {
  const w = await world();
  await w.shards(...names);
  const builds = await w.start(A);
  w.goLive(map(builds));
  w.live.others = () => ({ done: map(builds) });
  return { ...w, builds, build: builds[0]!.build };
}

describe("the deploy lock", () => {
  it("refuses a second holder and names the first, since when and until when", async () => {
    const w = await world();
    const first = await w.lease();
    expect(first.after).toBeNull();
    const e = await w.lease().catch((e: Error) => e.message);
    expect(e).toContain(`${first.holder} holds the deploy lock since ${new Date(START).toISOString()}, until ${new Date(START + LEASE_MS).toISOString()}`);
    await first.release();
    expect((await w.lease()).after).toBeNull();
  });

  it("ends by D1's clock: the next one takes it and knows whose it was, and the first can do nothing more", async () => {
    const w = await world();
    const killed = await w.lease();
    w.clock.now += LEASE_MS - 1;
    await expect(w.lease()).rejects.toThrow("holds the deploy lock");
    w.clock.now += 1;
    const next = await w.lease();
    expect(next.after).toBe(killed.holder);
    await expect(killed.renew()).rejects.toThrow("no longer holds the deploy lock");
    await expect(recordRemoval(w.exec, killed, A)).rejects.toThrow("no longer holds the deploy lock");
    expect(await w.record()).toBeUndefined();
    await killed.release();
    await expect(next.renew()).resolves.toBe(LEASE_MS);
  });

  it("is not renewed once it was over, also when nobody took it", async () => {
    const w = await world();
    const l = await w.lease();
    w.clock.now += LEASE_MS;
    await expect(l.renew()).rejects.toThrow("no longer holds");
  });

  it("counts what is left from before the renewal was sent, and does not cover a call with too little of it", async () => {
    const w = await world();
    const slow = await DeployLease.acquire(async (sql, ...p) => {
      const r = await w.exec(sql, ...p);
      if (sql.startsWith("UPDATE")) w.clock.now += 200_000;
      return r;
    }, "chat", "prod", "deploy", w.now);
    await expect(slow.renew()).resolves.toBe(LEASE_MS - 200_000);
    await expect(slow.cover(60_000)).rejects.toThrow("too little of the deploy lock is left");
    await expect(slow.cover(50_000)).resolves.toBeUndefined();
  });

  it("is taken when only the answer was lost", async () => {
    const w = await world();
    const l = await DeployLease.acquire(async (sql, ...p) => { const r = await w.exec(sql, ...p); return sql.startsWith("UPDATE") ? [] : r; }, "chat", "prod", "deploy", w.now);
    await expect(w.lease()).rejects.toThrow(l.holder);
  });

  it("and the directory lock keep each other out; an ended one keeps nobody out", async () => {
    const w = await world();
    const l = await w.lease();
    await expect(DirectoryLock.acquire(w.exec, "chat", "prod", "migrate")).rejects.toThrow("a deploy holds the deploy lock");
    w.clock.now += LEASE_MS;
    const dir = await DirectoryLock.acquire(w.exec, "chat", "prod", "migrate");
    await expect(w.lease()).rejects.toThrow("migrate holds the directory lock");
    await dir.release();
    expect((await w.lease()).after).toBe(l.holder);
  });
});

describe("numbers and announcements", () => {
  it("only rise, over builds and removals, and start at D1's clock when the registry forgot them", async () => {
    const w = await world();
    const [first] = await w.start(A);
    expect(first!.build).toBe(seconds);
    const removed = await w.remove(A);
    expect(removed).toBe(seconds + 1);
    expect(await w.record()).toMatchObject({ build: seconds, removed, ready: 0, incs: null });
    const [second] = await w.start(A);
    expect(second!.build).toBe(seconds + 2);
    await w.exec("DELETE FROM gidx_builds");
    w.clock.now += 60_000;
    expect((await w.start(A))[0]!.build).toBe(seconds + 60);
  });

  it("tells every bucket the build and that nothing up to the removal counts", async () => {
    const w = await world();
    await w.remove(A);
    const [b] = await w.start(A);
    expect(w.live.calls.filter((c) => c.ops.length).map((c) => [c.from, c.limit, c.ops])).toEqual([0, 64].map((from) => [from, 64, [{ op: "announce", index: A.id, build: b!.build, since: b!.build }]]));
    expect((await w.record()).incs).toMatch(/^[0-9a-f]{64}$/);
  });

  it("takes a higher number when a bucket knows a later one", async () => {
    const w = await world();
    w.bucket(100).announce(A.id, seconds + 500, "check");
    const builds = await w.start(A, B);
    expect(map(builds)).toEqual({ [A.id]: seconds + 501, [B.id]: seconds });
    expect(await w.record()).toMatchObject({ build: seconds + 501 });
  });

  it("asks again the buckets that did not answer, and records no announcement that did not reach all", async () => {
    const w = await world();
    w.live.down = 3;
    await w.start(A);
    expect(w.waits.length).toBeGreaterThan(0);
    w.live.dead = new Set([3, 70]);
    await expect(w.start(A)).rejects.toThrow("2 of 128 index buckets did not answer (3, 70): index bucket 3: no answer");
    expect(await w.record()).toMatchObject({ incs: null });
  });

  it("names the buckets in which `ready` could not be taken back", async () => {
    const w = await building();
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    w.live.dead = new Set([9]);
    expect(await withdrawReady(w, [A])).toEqual({ missed: [9], error: "index bucket 9: no answer" });
    expect(w.ready(A.id, w.build)).toBe(1);
  });

  it("a removal leaves a later build alone", async () => {
    const w = await building();
    const upTo = await w.remove(A);
    const [back] = await w.start(A);
    expect(await removeIndexes(w, [{ id: A.id, upTo }])).toMatchObject({ missed: [], busy: false });
    expect(w.bucket(0).announce(A.id, back!.build, "check").least).toBe(back!.build);
  });
});

describe("the walk", () => {
  it("marks every bucket once every shard is done, and records it", async () => {
    const w = await building("room:a", "room:b");
    expect(await w.finish(w.builds)).toEqual({ state: "ready", shards: 3 });
    expect(w.live.asked.sort()).toEqual(["global:main", "room:a", "room:b"]);
    expect(w.ready(A.id, w.build)).toBe(N);
    expect(await w.record()).toMatchObject({ ready: w.build, check: "check", walk: null });
    // Nobody waits for the lock.
    await w.lease();
  });

  it("waits for a shard that is still sending its rows", async () => {
    const w = await building("room:a", "room:b");
    let left = 6;
    w.live.done["room:b"] = () => ({ done: { [A.id]: left-- > 0 ? 0 : w.build } });
    expect(await w.finish(w.builds)).toEqual({ state: "ready", shards: 3 });
    expect(w.live.asked.filter((s) => s === "room:a")).toHaveLength(1);
  });

  it("stops waiting in the end, and another machine goes on with the shards that are left", async () => {
    const w = await building("room:a", "room:b", "room:c");
    w.live.done["room:b"] = () => ({ done: { [A.id]: 0 } });
    expect(await w.finish(w.builds, { workingMs: 60_000 })).toMatchObject({ state: "incomplete", why: "1 shard is not done", report: { failed: [{ shard: "room:b", error: "still sending its rows of orders.by_ref" }] } });
    expect(w.ready(A.id, w.build)).toBe(0);
    expect((await w.record()).walk).toEqual({ after: "room:c", failed: ["room:b"] });
    delete w.live.done["room:b"];
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked).toEqual(["global:main", "room:b"]);
  });

  it("starts from the first shard when its builds did not get equally far", async () => {
    const w = await world();
    await w.shards("room:a", "room:b");
    const builds = await w.start(A, B);
    w.goLive(map(builds));
    w.live.others = () => ({ done: map(builds) });
    await w.exec("UPDATE gidx_builds SET walk = ? WHERE index_id = ?", JSON.stringify({ after: "room:b", failed: [] }), A.id);
    expect(await w.finish(builds)).toMatchObject({ state: "ready", shards: 3 });
  });

  it("never marks a build from a catalog that may miss shards", async () => {
    const w = await building("room:a");
    w.live.features = ["shards", "shards-kinds-all", "shards-losses", "shards-migration", "shards-occupancy-cross-check"];
    w.live.api.shards = () => ({ ok: true, shards: [{ shard: "global:main" }, { shard: "room:a" }], next: null });
    w.live.api["shards/migration"] = () => ({ ok: true, layout: "buckets", root: "decided", n: N, incarnation: "i1", dirDoId: "d", maxRowid: 0, losses: { since: 1, acked: 0 } });
    w.live.api["shards/buckets"] = () => ({ ok: true, missing: [], errors: [], next: null });
    expect(await w.finish(w.builds)).toMatchObject({ state: "incomplete", why: expect.stringContaining("the shard catalog may miss shards") });
    expect(w.ready(A.id, w.build)).toBe(0);
  });

  it("does not record the walk of a build that another deploy ended meanwhile", async () => {
    const w = await building("room:a", "room:b");
    let removed: Promise<number> | undefined;
    w.live.done["room:b"] = () => ((removed ??= w.remove(A)), { done: map(w.builds) });
    expect(await w.finish(w.builds)).toMatchObject({ state: "overtaken", why: expect.stringContaining("a deploy without it took the number") });
    await removed;
    expect(w.ready(A.id, w.build)).toBe(0);
    expect(await w.record()).toMatchObject({ ready: 0, walk: null });
  });

  it("needs a new build when a bucket lost its data before the walk, or during it", async () => {
    const w = await building("room:a");
    w.lose(5);
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", above: w.build, why: expect.stringContaining("is not the one that build") });
    expect(w.live.asked).toEqual([]);
    const again = await w.start({ ...A, above: w.build });
    w.goLive(map(again));
    w.live.others = () => (w.lose(7), { done: map(again) });
    expect(await w.finish(again)).toMatchObject({ state: "restart", why: expect.stringContaining("lost its data") });
    expect((await w.record()).ready).toBe(0);
  });

  it("needs a new build when the directory secret changed before the walk, or during it", async () => {
    const w = await building("room:a");
    w.live.check = "another";
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", above: w.build, why: expect.stringContaining("or the directory secret changed since") });
    expect(w.live.asked).toEqual([]);
    const again = await w.start({ ...A, above: w.build });
    w.goLive(map(again));
    w.live.others = () => ((w.live.check = "a third"), { done: map(again) });
    expect(await w.finish(again)).toMatchObject({ state: "restart", why: expect.stringContaining("or the directory secret changed") });
    expect([w.ready(A.id, w.build), w.ready(A.id, again[0]!.build), (await w.record()).ready]).toEqual([0, 0, 0]);
  });

  it("does not mark a build that was removed between the walk's end and the lock", async () => {
    const w = await building("room:a");
    let removed = false;
    const exec: typeof w.exec = async (sql, ...p) => {
      if (!removed && sql.startsWith("UPDATE environments SET deploy_op = ?")) removed = !!(await w.remove(A));
      return w.exec(sql, ...p);
    };
    expect(await w.finish(w.builds, { exec })).toMatchObject({ state: "overtaken" });
    expect(removed).toBe(true);
    expect(w.ready(A.id, w.build)).toBe(0);
  });

  it("needs a higher build when a bucket knows a later one that the registry does not", async () => {
    const w = await building("room:a");
    w.bucket(3).announce(A.id, w.build + 5, "check");
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", above: w.build + 5 });
    expect(w.live.asked).toEqual([]);
  });

  it("needs a higher build when a shard is done with a later one", async () => {
    const w = await building("room:a");
    w.live.done["room:a"] = () => ({ done: { [A.id]: w.build + 9 } });
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", above: w.build + 9 });
  });

  it("says that the layout secret or the directory secret is missing", async () => {
    const w = await building("room:a");
    w.live.done["global:main"] = () => ({ done: { [A.id]: 0 }, blocked: "layout_secret" });
    expect(await w.finish(w.builds)).toMatchObject({ state: "incomplete", why: expect.stringContaining("EMBER_DIR_LAYOUT") });
    w.live.done["global:main"] = () => ({ done: { [A.id]: 0 }, blocked: "directory_secret" });
    expect(await w.finish(w.builds)).toMatchObject({ state: "incomplete", why: expect.stringContaining("EMBER_DIRECTORY_SECRET") });
    expect(w.live.asked).toEqual(["global:main"]);
  });

  it("stays incomplete while a bucket does not take `ready`, and only that is left to do", async () => {
    const w = await building("room:a");
    w.live.before = (b) => void (b.ops[0]?.op === "ready" && w.live.dead.add(9));
    expect(await w.finish(w.builds)).toMatchObject({ state: "incomplete", why: expect.stringContaining("index buckets did not answer (9)") });
    expect((await w.record()).ready).toBe(0);
    w.live.dead.clear();
    w.live.before = null;
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked).toEqual(["global:main"]);
  });
});

describe("what is live decides `ready`", () => {
  // The deploy that had the lock before was killed once its last call was sent, and Cloudflare applied it late: the registry
  // knows nothing of it.
  const landed: Array<[string, (w: Awaited<ReturnType<typeof building>>) => void, string]> = [
    ["a version without the index", (w) => w.goLive(null), "without orders.by_ref"],
    ["a version with the build before", (w) => w.goLive({ [A.id]: w.build - 1 }), `with the build ${seconds - 1} of orders.by_ref, not ${seconds}`],
    ["a share of the traffic on another version", (w) => w.goLive(map(w.builds), null), "without orders.by_ref"],
  ];
  it.each(landed)("%s that lands during the walk keeps the index incomplete", async (_, land, why) => {
    const w = await building("room:a");
    w.live.done["room:a"] = () => (land(w), { done: map(w.builds) });
    expect(await w.finish(w.builds)).toMatchObject({ state: "incomplete", why: expect.stringContaining(why) });
    expect(w.ready(A.id, w.build)).toBe(0);
    expect((await w.record()).ready).toBe(0);
  });

  it("nothing is marked while Cloudflare does not say what is live, or a deploy is in its last step", async () => {
    const w = await building("room:a");
    await expect(w.finish(w.builds, { live: () => Promise.reject(new Error("no answer")) })).rejects.toThrow("no answer");
    const other = await w.lease();
    await expect(w.finish(w.builds)).rejects.toThrow("holds the deploy lock");
    expect(w.ready(A.id, w.build)).toBe(0);
    await other.release();
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
  });
});
