// The builds of global indexes (docs/design/routing.md §3.7, #248 slice 2c1): the registry's numbers, the deploy lock that ends
// by itself, and the walk that ends with `ready`. Against the fake Cloudflare account and its node:sqlite D1, with a Worker
// whose index buckets are the engine's own (`GidxBucket`) and whose shards say what each test makes them say.
import { partitionOf } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { DeployLease, LEASE_MS } from "../src/deploy-lease.ts";
import { DirectoryLock } from "../src/directory-registry.ts";
import { type BuildRun, finishBuilds, type GidxArmAnswer, type IndexBuild, readBuilds, recordLive, recordRemoval, removeIndexes, servedVersions, startBuilds, withdrawReady } from "../src/global-indexes.ts";
import { D1Registry } from "../src/registry.ts";
import { type WalkProgress, walkShards } from "../src/shard-walk.ts";
import { fakeAccount } from "./fake-account.ts";
import { fakeIndexBuckets } from "./fake-index-buckets.ts";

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
  const buckets = fakeIndexBuckets(N);
  const live = {
    /** What a shard is done with; `others`: the shards not named. */
    done: {} as Record<string, () => Partial<GidxArmAnswer> | Response | Promise<Partial<GidxArmAnswer>>>, others: (): Partial<GidxArmAnswer> => ({ done: {} }),
    asked: [] as string[],
    /** The check value of the live version's directory secret. */
    check: "check",
    api: {} as Record<string, () => unknown>, features: [] as string[],
    /** The version of the last deploy from here. */
    since: "",
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.slice("/api/_ember/".length);
    if (path === "capabilities") return Response.json({ ok: true, features: live.features, directory: { protocol: 1 } });
    if (live.api[path]) return Response.json(live.api[path]());
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (path === "directory/arm") {
      live.asked.push(body.shard);
      const a = await (live.done[body.shard] ?? live.others)();
      return a instanceof Response ? a : Response.json({ ok: true, shard: body.shard, done: {}, refused: null, ...a });
    }
    if (path !== "directory/buckets") return Response.json({ ok: false }, { status: 404 });
    return buckets.answer(body, { get check() { return live.check; } });
  }) as typeof fetch;
  const target = { url: BASE, adminToken: "admin", fetch: fetchImpl };
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); clock.now += ms; };
  const now = () => clock.now;
  const lines: string[] = [];
  /** A deployment of versions that name `builds`. */
  const goLive = (...versions: Array<Record<string, number> | null>) => {
    const ids = versions.map((v) => cf.addVersion(WORKER, v ? [{ type: "plain_text", name: "EMBER_GIDX", text: JSON.stringify(v) }] : []));
    serve(...ids);
    return ids;
  };
  const serve = (...ids: string[]) => cf.deployNow(WORKER, ids.map((version_id) => ({ version_id, percentage: 100 / ids.length })));
  /** `ember deploy` of a version that names `builds`, whose shards are done with them. */
  const deployed = async (builds: IndexBuild[]) => {
    live.since = goLive(map(builds))[0]!;
    live.others = () => ({ done: map(builds) });
    const l = await lease();
    await recordLive(exec, l, builds, deployment());
    await l.release();
  };
  /** Cloudflare's id of the deployment in service. */
  const deployment = () => `d-${WORKER}-${cf.history.get(WORKER)!.length}`;
  /** Cloudflare keeps only the last `n` deployments in its list. */
  const listed = (n: number) => async (since: readonly string[]) =>
    servedVersions({ call: async (...a: Parameters<typeof cf.client.call>) => {
      const x = await cf.client.call<any>(...a);
      return x.deployments ? { deployments: x.deployments.slice(0, n) } : x;
    } } as never, WORKER, since);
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
    live.asked.length = buckets.calls.length = 0;
    return finishBuilds({ exec, project: "chat", env: "prod", target, sleep, now, builds, served: (since) => servedVersions(cf.client, WORKER, since), log: (l) => lines.push(l), ...o });
  };
  const shards = async (...names: string[]) => {
    for (const s of names) await exec("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES ('chat', 'prod', ?, 'room', ?, 0)", s, s.slice(5));
  };
  const record = async (index = A) => (await readBuilds(exec, "chat", "prod")).get(index.id)!;
  return { clock, cf, exec, live, target, sleep, now, waits, lines, goLive, serve, deployed, deployment, listed, lease, start, remove, finish, shards, ...buckets, buckets, record };
}
const map = (builds: IndexBuild[]) => Object.fromEntries(builds.map((b) => [b.id, b.build]));
/** One build of A whose version is live and whose shards are done with it. */
async function building(...names: string[]) {
  const w = await world();
  await w.shards(...names);
  const builds = await w.start(A);
  await w.deployed(builds);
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
    expect(w.buckets.calls.filter((c) => c.ops.length).map((c) => [c.from, c.limit, c.ops])).toEqual([0, 64].map((from) => [from, 64, [{ op: "announce", index: A.id, build: b!.build, since: b!.build }]]));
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
    w.buckets.down = 3;
    await w.start(A);
    expect(w.waits.length).toBeGreaterThan(0);
    w.buckets.dead = new Set([3, 70]);
    await expect(w.start(A)).rejects.toThrow("2 of 128 index buckets did not answer (3, 70): index bucket 3: no answer");
    expect(await w.record()).toMatchObject({ incs: null });
  });

  it("names the buckets in which `ready` could not be taken back", async () => {
    const w = await building();
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    w.buckets.dead = new Set([9]);
    const lease = await w.lease();
    const upTo = await recordRemoval(w.exec, lease, A);
    expect(await withdrawReady({ ...w, lease }, [{ id: A.id, upTo }])).toEqual({ missed: [9], error: "index bucket 9: no answer", later: [] });
    expect(w.ready(A.id, w.build)).toBe(1);
  });

  it("a deploy that slept past its lock takes no `ready` back from the build that another one gave since", async () => {
    const w = await building();
    const asleep = await w.lease();
    const removal = { id: A.id, upTo: await recordRemoval(w.exec, asleep, A) };
    w.clock.now += LEASE_MS;
    const again = await w.start(A);
    await w.deployed(again);
    expect(await w.finish(again)).toMatchObject({ state: "ready" });
    w.buckets.calls.length = 0;
    await expect(withdrawReady({ ...w, lease: asleep }, [removal])).rejects.toThrow("no longer holds the deploy lock");
    expect(w.buckets.calls).toEqual([]);
    // The lock was over only after the renewal: the buckets refuse by themselves.
    const renew = async () => LEASE_MS;
    expect(await withdrawReady({ ...w, lease: Object.assign(Object.create(asleep), { renew }) as DeployLease }, [removal])).toEqual({ missed: [], error: null, later: [A.id] });
    expect(w.ready(A.id, again[0]!.build)).toBe(N);
  });

  it("stops when the buckets' secret or layout changes between two pages of them", async () => {
    const w = await building();
    w.buckets.before = (b) => void (b.from === 64 && (w.live.check = "another"));
    await expect(w.start(A)).rejects.toThrow("the index buckets' layout or secret changed while they were asked");
    expect(await w.record()).toMatchObject({ incs: null });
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
    expect((await w.record()).walk).toEqual({ after: "room:c", failed: ["room:b"], seen: expect.stringMatching(/^[\w-]{16}$/) });
    delete w.live.done["room:b"];
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked).toEqual(["global:main", "room:b"]);
  });

  it("starts from the first shard when its builds did not get equally far", async () => {
    const w = await world();
    await w.shards("room:a", "room:b");
    const builds = await w.start(A, B);
    await w.deployed(builds);
    w.live.done["room:b"] = () => ({ done: { ...map(builds), [B.id]: 0 } });
    expect(await w.finish(builds, { workingMs: 0 })).toMatchObject({ state: "incomplete" });
    delete w.live.done["room:b"];
    await w.exec("UPDATE gidx_builds SET walk = NULL WHERE index_id = ?", B.id);
    expect(await w.finish(builds)).toMatchObject({ state: "ready", shards: 3 });
  });

  it("never marks a build from a catalog that may miss shards", async () => {
    const w = await building("room:a");
    w.live.features = ["shards", "shards-kinds-all", "shards-losses", "shards-migration", "shards-occupancy-cross-check"];
    w.live.api.shards = () => ({ ok: true, shards: [{ shard: "global:main" }, { shard: "room:a" }], next: null });
    w.live.api["shards/migration"] = () => ({ ok: true, layout: "buckets", root: "decided", n: N, incarnation: "i1", dirDoId: "d", maxRowid: 0, losses: { since: 1, acked: 0, rows: [] } });
    w.live.api["shards/buckets"] = () => ({ ok: true, missing: [], errors: [], next: null });
    expect(await w.finish(w.builds)).toMatchObject({ state: "incomplete", why: expect.stringMatching(/the shard catalog may miss shards: the directory records loss \d, acknowledged up to \d/) });
    expect(w.ready(A.id, w.build)).toBe(0);
  });

  it("does not record the walk of a build that another deploy ended meanwhile", async () => {
    const w = await building("room:a", "room:b");
    let removed: Promise<number> | undefined;
    w.live.done["room:b"] = () => ((removed ??= w.remove(A)), { done: map(w.builds) });
    expect(await w.finish(w.builds)).toMatchObject({ state: "overtaken", why: expect.stringContaining("a version without it took the number") });
    await removed;
    expect(w.ready(A.id, w.build)).toBe(0);
    expect(await w.record()).toMatchObject({ ready: 0, walk: null });
  });

  it("needs a new build when a bucket lost its data before the walk, or during it", async () => {
    const w = await building("room:a");
    w.lose(5);
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", spent: [{ index: A.id, build: w.build, above: w.build }], why: expect.stringContaining("is not the one that build") });
    expect(w.live.asked).toEqual([]);
    const again = await w.start({ ...A, above: w.build });
    await w.deployed(again);
    w.live.others = () => (w.lose(7), { done: map(again) });
    expect(await w.finish(again)).toMatchObject({ state: "restart", why: expect.stringContaining("lost its data") });
    expect((await w.record()).ready).toBe(0);
  });

  it("needs a new build when the directory secret changed before the walk, or during it", async () => {
    const w = await building("room:a");
    w.live.check = "another";
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", why: expect.stringContaining("or the directory secret changed since") });
    expect(w.live.asked).toEqual([]);
    const again = await w.start({ ...A, above: w.build });
    await w.deployed(again);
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
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", spent: [{ above: w.build + 5 }] });
    expect(w.live.asked).toEqual([]);
    // The registry says so: no later run goes on with it, and the next number is above.
    expect(await w.record()).toMatchObject({ build: w.build + 5, incs: null });
  });

  it("needs a higher build when a shard is done with a later one", async () => {
    const w = await building("room:a");
    w.live.done["room:a"] = () => ({ done: { [A.id]: w.build + 9 } });
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", spent: [{ above: w.build + 9 }] });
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
    w.buckets.before = (b) => void (b.ops[0]?.op === "ready" && w.buckets.dead.add(9));
    expect(await w.finish(w.builds)).toMatchObject({ state: "incomplete", why: expect.stringContaining("index buckets did not answer (9)") });
    expect((await w.record()).ready).toBe(0);
    w.buckets.dead.clear();
    w.buckets.before = null;
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked).toEqual(["global:main"]);
  });
});

describe("a walk that goes on", () => {
  /** A walk of rooms b and c that stopped because of room:c; nothing of it is left to do but that shard. */
  const stopped = async () => {
    const w = await building("room:b", "room:c");
    w.live.done["room:c"] = () => ({ done: { [A.id]: 0 } });
    expect(await w.finish(w.builds, { workingMs: 0 })).toMatchObject({ state: "incomplete" });
    delete w.live.done["room:c"];
    return w;
  };
  const all = ["global:main", "room:b", "room:c"];

  it("asks only what is left under the same deployment and the same shards", async () => {
    const w = await stopped();
    await w.shards("room:d");
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked).toEqual(["global:main", "room:d", "room:c"]);
  });

  it("asks a shard that was created below its cursor since", async () => {
    const w = await stopped();
    await w.shards("room:a");
    w.live.done["room:a"] = () => ({ done: { [A.id]: 0 } });
    expect(await w.finish(w.builds, { workingMs: 0 })).toMatchObject({ state: "incomplete", report: { failed: [{ shard: "room:a" }] } });
    expect(w.live.asked).toEqual(expect.arrayContaining(["room:a", ...all]));
    expect(w.ready(A.id, w.build)).toBe(0);
    // Its own list counts from here on: only what is left.
    delete w.live.done["room:a"];
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked).toEqual(["global:main", "room:a"]);
  });

  it("also when one of the same count was deleted, or the progress is from before the names were kept", async () => {
    const w = await stopped();
    await w.shards("room:a");
    await w.exec("DELETE FROM shards WHERE shard = 'room:b'");
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked).toEqual(["global:main", "room:a", "room:c"]);

    const old = await stopped();
    await old.exec("UPDATE gidx_builds SET walk = json_remove(walk, '$.seen')");
    expect(await old.finish(old.builds)).toMatchObject({ state: "ready" });
    expect(old.live.asked).toEqual(all);
  });

  it("keeps no cursor when the shards could not be listed again at the end", async () => {
    const w = await building("room:b", "room:c");
    let lists = 0;
    const exec: typeof w.exec = async (sql, ...p) => {
      if (/SELECT shard.* FROM shards/s.test(sql) && lists++ > 0) {
        await w.shards("room:a");
        throw new Error("D1 is down");
      }
      return w.exec(sql, ...p);
    };
    await expect(w.finish(w.builds, { exec })).rejects.toThrow("D1 is down");
    expect((await w.record()).walk).toBeNull();
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked).toEqual(["global:main", "room:a", "room:b", "room:c"]);
  });

  it("goes on across deployments that name the same build, between two runs and during one", async () => {
    const w = await stopped();
    w.goLive(map(w.builds));
    w.live.done["room:c"] = () => (w.goLive(map(w.builds)), { done: map(w.builds) });
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked).toEqual(["global:main", "room:c"]);
    expect(await w.record()).toMatchObject({ ready: w.build, liveSince: w.deployment() });
  });

  /** Enough for 21 groups. */
  const many = Array.from({ length: 640 }, (_, i) => `room:a${String(i).padStart(3, "0")}`);
  it("does not ask a shard again that was not done and is deleted since: the call would make it anew", async () => {
    const w = await building(...many, "room:c");
    for (const x of ["room:a100", "room:c"]) w.live.done[x] = () => ({ done: { [A.id]: 0 } });
    expect(await w.finish(w.builds, { workingMs: 0 })).toMatchObject({ state: "incomplete" });
    expect((await w.record()).walk!.failed).toEqual(["room:a100", "room:c"]);
    w.live.done = {};
    await w.exec("DELETE FROM shards WHERE shard = 'room:a100'");
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked.length).toBeLessThan(80);
    expect(w.live.asked).toContain("room:c");
    expect(w.live.asked).not.toContain("room:a100");
  });

  it("of many shards, asks again only the group in which a name is new or gone", async () => {
    for (const change of [(w: Awaited<ReturnType<typeof building>>) => w.shards("room:a100x"), (w: Awaited<ReturnType<typeof building>>) => w.exec("DELETE FROM shards WHERE shard = 'room:a100'")]) {
      const w = await building(...many, "room:c");
      w.live.done["room:c"] = () => ({ done: { [A.id]: 0 } });
      expect(await w.finish(w.builds, { workingMs: 0 })).toMatchObject({ state: "incomplete" });
      expect((await w.record()).walk!.seen).toHaveLength(21 * 16);
      delete w.live.done["room:c"];
      await change(w);
      expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
      const group = partitionOf("room:a100", 21);
      const its = many.filter((x) => partitionOf(x, 21) === group);
      if (w.live.asked.includes("room:a100x")) {
        const theirs = many.filter((x) => partitionOf(x, 21) === partitionOf("room:a100x", 21));
        expect([...w.live.asked].sort()).toEqual(["global:main", "room:a100x", "room:c", ...theirs].sort());
      } else expect([...w.live.asked].sort()).toEqual(["global:main", "room:c", ...its.filter((x) => x !== "room:a100")].sort());
      expect(w.live.asked.length).toBeLessThan(80);
      expect(w.lines.join("\n")).toMatch(/asking \d+ of those \d+ again/);
    }
  });

  it("a walk that is stopped again and again, with new names each time, never goes back, and forgets none of them", async () => {
    const all = Array.from({ length: 40_000 }, (_, i) => `room:${String(i).padStart(6, "0")}`);
    const asked = new Set<string>();
    let from: WalkProgress | null = null;
    let again = 0;
    /** Stops at the `n`th shard. */
    const walk = async (n: number) => {
      let left = n;
      await walkShards({
        label: "x", doing: "asking", done: "done", main: null, rate: 1_000, from, catalog: async () => all, sleep: async () => {}, now: () => 0,
        ask: async (s) => { if (!left--) throw new Error("killed"); asked.add(s); return null; }, save: async (p) => void (from = p),
        log: (l) => void (again = Number(/asking (\d+) of those/.exec(l)?.[1] ?? again)),
      }).catch((e: Error) => expect(e.message).toBe("killed"));
      return from!;
    };
    let at = (await walk(30_000)).after!;
    const fresh: string[] = [];
    // The third stops among the names whose group is not the same any more: 30 groups, about 700 names.
    for (const n of [5_000, 5_000, 300, 1_000]) {
      for (let i = 0; i < 30; i++) fresh.push(`room:${String(i * 900).padStart(6, "0")}-${fresh.length}`);
      all.push(...fresh.slice(-30));
      const p = await walk(n);
      expect(p.after! >= at, `${p.after} after ${at}`).toBe(true);
      at = p.after!;
      // Those come first, and what is left of them does not grow into other groups.
      if (n === 5_000) expect(fresh.filter((s) => !asked.has(s))).toEqual([]);
      expect(again, String(n)).toBeLessThan(2_500);
    }
    await walk(Infinity);
    expect(all.filter((s) => !asked.has(s))).toEqual([]);
  });

  it("many shards that failed before are asked last: the walk goes on past them", async () => {
    const all = Array.from({ length: 400 }, (_, i) => `room:${String(i).padStart(3, "0")}`);
    const [failed, asked] = [all.slice(0, 200), new Set<string>()];
    let kept: WalkProgress | null = null;
    const o = { label: "x", doing: "asking", done: "done", main: null, rate: 50, catalog: async () => all, sleep: async () => {}, now: () => 0, save: async (p: WalkProgress) => void (kept = p) };
    // The first 300, of which 200 refuse.
    await walkShards({ ...o, ask: async (s) => { if (s === "room:299") throw new Error("killed"); return failed.includes(s) && s !== "room:000" ? { error: "no", refused: true } : null; } }).catch(() => {});
    expect(kept!.failed.length).toBeGreaterThan(150);
    const r = await walkShards({ ...o, from: kept, ask: async (s) => (asked.add(s), failed.includes(s) ? { error: "no", refused: true } : null) });
    expect([r.stopped, asked.has("room:399")]).toEqual([undefined, true]);
  });

  it("a walk whose runs are all cut short ends once at most 500 shards fail, and asks each of them again", async () => {
    const all = Array.from({ length: 8_000 }, (_, i) => `room:${String(i).padStart(5, "0")}`);
    // How many refuse in each run; the last number stays.
    for (const downs of [[700, 1], [1_200, 400], [1_200, 600, 600, 1]]) {
      const asked = new Set<string>();
      let kept: WalkProgress | null = null;
      let runs = 0;
      for (let killed = true; killed; runs++) {
        expect(runs).toBeLessThan(9);
        killed = false;
        let left = 2_000;
        const refuses = new Set(all.slice(100, 100 + downs[Math.min(runs, downs.length - 1)]!));
        const run = walkShards({
          label: "x", doing: "asking", done: "done", main: null, rate: 100, from: kept, catalog: async () => all, sleep: async () => {}, now: () => 0, save: async (p) => void (kept = p),
          ask: async (s) => { if (!left--) throw new Error("killed"); if (refuses.has(s)) return { error: "no", refused: true }; asked.add(s); return null; },
        });
        await run.catch((e: Error) => { expect(e.message).toBe("killed"); killed = true; });
      }
      expect(all.length - asked.size).toBe(downs.at(-1));
    }
  });

  it("a run that is not cut loses none of the names past 500", async () => {
    const all = Array.from({ length: 3_000 }, (_, i) => `room:${String(i).padStart(5, "0")}`);
    const down = all.slice(100, 900);
    let kept: WalkProgress | null = null;
    const o = { label: "x", doing: "asking", done: "done", main: null, rate: 100, catalog: async () => all, sleep: async () => {}, now: () => 0, save: async (p: WalkProgress) => void (kept = p) };
    await walkShards({ ...o, ask: async (s) => (down.includes(s) ? { error: "no", refused: true } : null) });
    const asked = new Set<string>();
    const r = await walkShards({ ...o, from: kept, ask: async (s) => (asked.add(s), null) });
    expect([r.failed, down.filter((s) => !asked.has(s))]).toEqual([[], []]);
  });

  it("asks again to the end a shard that was at work and then did not answer for a moment", async () => {
    const w = await building("room:a");
    let n = 0;
    w.live.done["room:a"] = () => (++n < 5 ? { done: { [A.id]: 0 } } : n < 7 ? Response.json({ ok: false }, { status: 503 }) : { done: map(w.builds) });
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(n).toBe(7);
  });

  it("asks a shard that was created during the walk", async () => {
    const w = await building("room:b", "room:c");
    w.live.done["room:c"] = async () => (await w.shards("room:a"), { done: map(w.builds) });
    w.live.done["room:a"] = () => ({ done: { [A.id]: 0 } });
    expect(await w.finish(w.builds, { workingMs: 0 })).toMatchObject({ state: "incomplete", report: { failed: [{ shard: "room:a" }] } });
    expect(w.ready(A.id, w.build)).toBe(0);
    // It is among the names that the progress is of.
    delete w.live.done["room:a"];
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    expect(w.live.asked).toEqual(["global:main", "room:a"]);
  });

  it("gives no `ready` when the catalog lost shards during the walk", async () => {
    const w = await building("room:a");
    const losses = { since: 1, acked: 1, rows: [] };
    w.live.features = ["shards", "shards-kinds-all", "shards-losses", "shards-migration", "shards-occupancy-cross-check"];
    w.live.api.shards = () => ({ ok: true, shards: [{ shard: "global:main" }, { shard: "room:a" }], next: null });
    w.live.api["shards/migration"] = () => ({ ok: true, layout: "buckets", root: "decided", n: N, incarnation: "i1", dirDoId: "d", maxRowid: 0, losses });
    w.live.api["shards/buckets"] = () => ({ ok: true, missing: [], errors: [], next: null });
    w.live.done["room:a"] = () => ((losses.since = 2), { done: map(w.builds) });
    expect(await w.finish(w.builds)).toMatchObject({ state: "incomplete", why: expect.stringMatching(/the shard catalog may miss shards: the directory records loss \d, acknowledged up to \d/) });
    expect(w.live.asked).toEqual(["global:main", "room:a"]);
    expect(w.ready(A.id, w.build)).toBe(0);
    // Nothing else held it back.
    losses.acked = 2;
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
  });
});

describe("what was in service decides `ready`", () => {
  // The deploy that had the lock before was killed once its last call was sent, and Cloudflare applied it late, or somebody
  // went back to another version outside the CLI: the registry knows nothing of it.
  const landed: Array<[string, (w: Awaited<ReturnType<typeof building>>) => void, string]> = [
    ["a version without the index", (w) => w.goLive(null), "serves traffic without orders.by_ref"],
    ["a version with the build before", (w) => w.goLive({ [A.id]: w.build - 1 }), `serves traffic with the build ${seconds - 1} of orders.by_ref, not ${seconds}`],
    ["a share of the traffic on another version", (w) => w.goLive(map(w.builds), null), "serves traffic without orders.by_ref"],
    ["a version without the index that came and went", (w) => (w.goLive(null), w.serve(w.live.since)), "served traffic without orders.by_ref"],
  ];
  it.each(landed)("%s during the walk spends the build", async (_, land, why) => {
    const w = await building("room:a");
    w.live.done["room:a"] = () => (land(w), { done: map(w.builds) });
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", why: expect.stringContaining(why), spent: [{ index: A.id, build: w.build, above: null }] });
    expect(w.ready(A.id, w.build)).toBe(0);
    const { removed } = await w.record();
    expect(await w.record()).toMatchObject({ build: w.build, ready: 0, incs: null, walk: null });
    expect(removed).toBeGreaterThan(w.build);
    // Nor does a later run go on with it, although the version is alone in service again.
    w.serve(w.live.since);
    expect(await w.finish(w.builds)).toMatchObject({ state: "overtaken", why: expect.stringContaining("a version without it took the number") });
    expect(w.live.asked).toEqual([]);
    expect(w.ready(A.id, w.build)).toBe(0);
  });

  it("also between two runs of the walk, with only `global:main` left to ask", async () => {
    const w = await building("room:a", "room:b");
    w.live.done["room:b"] = () => ({ done: { [A.id]: 0 } });
    expect(await w.finish(w.builds, { workingMs: 0 })).toMatchObject({ state: "incomplete" });
    delete w.live.done["room:b"];
    w.goLive(null);
    w.serve(w.live.since);
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", why: expect.stringContaining("served traffic without orders.by_ref") });
    expect(w.live.asked).toEqual([]);
    const again = await w.start(A);
    // Nothing sent before that version counts in the new build, however late it comes.
    expect(w.buckets.calls.at(-1)!.ops).toEqual([{ op: "announce", index: A.id, build: again[0]!.build, since: again[0]!.build }]);
    expect(again[0]!.build).toBeGreaterThan(w.build);
    await w.deployed(again);
    expect(await w.finish(again)).toMatchObject({ state: "ready", shards: 3 });
    // The run of the build before says nothing of the one that is complete.
    expect(await w.finish(w.builds)).toEqual({ state: "overtaken", why: `orders.by_ref: its build is ${again[0]!.build} now, not ${w.build}` });
  });

  it("spends only the builds that such a version does not name, and never one that another deploy began meanwhile", async () => {
    const w = await world();
    const builds = await w.start(A, B);
    await w.deployed(builds);
    w.goLive({ [A.id]: builds[0]!.build });
    let next: IndexBuild[] = [];
    const exec: typeof w.exec = async (sql, ...p) => {
      if (!next.length && sql.includes("SET removed = MAX(build + 1")) next = await w.start(B);
      return w.exec(sql, ...p);
    };
    expect(await w.finish(builds, { exec })).toMatchObject({ state: "restart", spent: [{ index: B.id }] });
    expect(await w.record(A)).toMatchObject({ build: builds[0]!.build, incs: expect.any(String) });
    expect(await w.record(B)).toMatchObject({ build: next[0]!.build, incs: expect.any(String) });
  });

  it.each([
    ["some of the buckets took it", 127, [9]],
    ["it was ready", 128, []],
  ] as const)("takes `ready` back when such a version comes to light after %s", async (_, took, dead) => {
    const w = await building("room:a");
    w.buckets.before = (b) => void (b.ops[0]?.op === "ready" && dead.forEach((d) => w.buckets.dead.add(d)));
    expect(await w.finish(w.builds)).toMatchObject({ state: dead.length ? "incomplete" : "ready" });
    expect(w.ready(A.id, w.build)).toBe(took);
    w.buckets.dead.clear();
    w.goLive(null);
    w.serve(w.live.since);
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", why: expect.stringContaining("served traffic without orders.by_ref"), lookups: "Lookups of orders.by_ref are incomplete until the next deploy builds it again" });
    expect(w.ready(A.id, w.build)).toBe(0);
    const { removed } = await w.record();
    expect(w.buckets.calls.at(-1)!.ops).toEqual([{ op: "withdraw", index: A.id, upTo: removed }]);
  });

  it("names the buckets it could not take `ready` back from, and the next run tells them", async () => {
    const w = await building("room:a");
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    w.goLive(null);
    w.serve(w.live.since);
    w.buckets.dead.add(9);
    // It cannot be asked at the start of a walk either: a version without the index is looked for before that.
    const why = /may say until the next deploy that nobody has a key when somebody has.*1 of 128 index buckets did not answer \(9\)/;
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart", lookups: expect.stringMatching(why) });
    expect(w.ready(A.id, w.build)).toBe(1);
    w.buckets.down = 99;
    expect(await w.finish(w.builds)).toMatchObject({ state: "overtaken", lookups: expect.stringMatching(/when somebody has.*busy/) });
    w.buckets.down = 0;
    w.buckets.dead.clear();
    expect(await w.finish(w.builds)).toMatchObject({ state: "overtaken", lookups: expect.stringContaining("are incomplete until the next deploy") });
    expect(w.ready(A.id, w.build)).toBe(0);
  });

  it("takes nothing back from the build that another deploy gave since", async () => {
    const w = await building("room:a");
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    w.goLive(null);
    w.serve(w.live.since);
    const next = w.build + 100;
    const announce = () => Array.from({ length: N }, (_, b) => w.bucket(b).announce(A.id, next, w.live.check, next).inc);
    let incs: string[] = [];
    w.buckets.before = (b) => void (b.ops[0]?.op === "withdraw" && !incs.length && (incs = announce()));
    expect(await w.finish(w.builds)).toMatchObject({ state: "restart" });
    expect(incs.map((inc, b) => w.bucket(b).ready(A.id, next, inc, w.live.check))).toEqual(incs.map(() => true));
  });

  it("also when something else is wrong with the build, or comes to light first", async () => {
    // A bucket lost its data, and the registry forgot a later build that a shard still names.
    const wrong: Array<(w: Awaited<ReturnType<typeof building>>) => void> = [
      (w) => (w.goLive(null), w.serve(w.live.since), w.lose(7)),
      (w) => (w.live.done["room:a"] = () => (w.goLive(null), w.serve(w.live.since), { done: { [A.id]: w.build + 5 } })),
    ];
    for (const go of wrong) {
      const w = await building("room:a");
      expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
      go(w);
      expect(await w.finish(w.builds)).toMatchObject({ state: "restart", why: expect.stringContaining("served traffic without orders.by_ref"), spent: [{ above: null }] });
      expect(w.ready(A.id, w.build)).toBe(0);
    }
  });

  it("waits for a list that does not have the deploy yet, and spends the builds when it does not go back that far", async () => {
    const w = await building("room:a");
    const all = w.listed(99);
    let late = 2;
    const served: BuildRun["served"] = async (since) => ({ ...(await all(since)), ...(late-- > 0 ? { versions: [null] } : {}) });
    expect(await w.finish(w.builds, { served })).toMatchObject({ state: "ready" });
    w.goLive(map(w.builds));
    expect(await w.finish(w.builds, { served: w.listed(1) })).toMatchObject({ state: "restart", why: expect.stringContaining("does not go back"), spent: [{ above: null }] });
  });

  it("nothing is marked while Cloudflare does not say what is live, or a deploy is in its last step", async () => {
    const w = await building("room:a");
    await expect(w.finish(w.builds, { served: () => Promise.reject(new Error("no answer")) })).rejects.toThrow("no answer");
    const other = await w.lease();
    await expect(w.finish(w.builds)).rejects.toThrow("holds the deploy lock");
    expect(w.ready(A.id, w.build)).toBe(0);
    await other.release();
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
  });

  it("nor once the lock was over when Cloudflare had answered", async () => {
    const w = await building("room:a");
    let n = 0;
    const served: BuildRun["served"] = async (since) => {
      const r = await servedVersions(w.cf.client, WORKER, since);
      if (++n === 2) w.clock.now += LEASE_MS;
      return r;
    };
    await expect(w.finish(w.builds, { served })).rejects.toThrow("no longer holds the deploy lock");
    expect(w.ready(A.id, w.build)).toBe(0);
  });

  it("a list that ends after the build's version came back does not hide what served before that", async () => {
    // A list of 11 ends with the version that came back, one of 12 with the one without the index before it, which looks like
    // the version before the build.
    for (const n of [11, 12, 13]) {
      const w = await building("room:a");
      w.goLive(null);
      w.serve(w.live.since);
      for (let i = 0; i < 10; i++) w.goLive(map(w.builds));
      expect(await w.finish(w.builds, { served: w.listed(n) }), String(n)).toMatchObject({ state: "restart", why: expect.stringContaining(n < 13 ? "does not go back" : "served traffic without orders.by_ref") });
    }
  });

  it("reads every page of the list: 10 deployments are not all that Cloudflare has", async () => {
    const w = await building("room:a");
    for (let i = 0; i < 230; i++) w.goLive(map(w.builds));
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
    const pages = () => w.cf.calls.filter((c) => c.path.includes("/deployments")).map((c) => c.path.split("deployments")[1]);
    expect(pages()).toEqual(["", "?per_page=100&page=1", "?per_page=100&page=2", "?per_page=100&page=3", ""]);
    // One that made another while the pages were read moves the rest down: none is there twice, and none is missed.
    const s = await building("room:a");
    s.goLive(null);
    for (let i = 0; i < 120; i++) s.goLive(map(s.builds));
    const served: BuildRun["served"] = (since) => servedVersions({ call: async (...a: Parameters<typeof s.cf.client.call>) => {
      const r = await s.cf.client.call(...a);
      if (a[1].includes("page=1")) s.goLive(map(s.builds));
      return r;
    } } as never, WORKER, since);
    expect(await s.finish(s.builds, { served })).toMatchObject({ state: "restart", why: expect.stringContaining("served traffic without orders.by_ref") });
  });

  it("a deployment that was deleted from the list leaves a doubt, which is no proof", async () => {
    type W = Awaited<ReturnType<typeof building>>;
    const outside = (w: W) => (w.goLive(null), w.cf.deleted.add(w.deployment()));
    const histories: Array<[string, (w: W) => void, string]> = [
      ["back to the version of the build", (w) => (outside(w), w.serve(w.live.since)), "went live a second time"],
      ["back to one from before the version in service", (w) => {
        const [older] = w.goLive(map(w.builds));
        w.goLive(map(w.builds));
        outside(w);
        w.serve(older!);
      }, "went live after a newer one"],
    ];
    for (const [name, go, why] of histories) {
      const w = await building("room:a");
      go(w);
      const r = await w.finish(w.builds);
      expect(r, name).toMatchObject({ state: "restart", why: expect.stringContaining(why), spent: [{ above: null }] });
      expect((r as { why: string }).why, name).toContain("nobody can say whether a version without orders.by_ref served since");
      expect(w.ready(A.id, w.build)).toBe(0);
    }
    // Neither a changed secret nor the steps of a gradual deploy, back to its first version included, are one.
    const w = await building("room:a");
    const next = w.cf.addVersion(WORKER, [{ type: "plain_text", name: "EMBER_GIDX", text: JSON.stringify(map(w.builds)) }]);
    for (const share of [10, 50]) w.cf.deployNow(WORKER, [{ version_id: next, percentage: share }, { version_id: w.live.since, percentage: 100 - share }]);
    w.serve(w.live.since);
    w.goLive(map(w.builds));
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
  });

  it("looks from where the last look ended, so a list need not go back to the build's first deployment for ever", async () => {
    const w = await building("room:a");
    const first = w.deployment();
    expect(await w.record()).toMatchObject({ liveSince: first });
    for (let i = 0; i < 9; i++) w.goLive(map(w.builds));
    w.live.done["room:a"] = () => ({ done: { [A.id]: 0 } });
    expect(await w.finish(w.builds, { workingMs: 0, served: w.listed(10) })).toMatchObject({ state: "incomplete" });
    expect(await w.record()).toMatchObject({ liveSince: w.deployment() });
    w.goLive(map(w.builds));
    delete w.live.done["room:a"];
    expect(await w.finish(w.builds, { served: w.listed(10) })).toMatchObject({ state: "ready" });
    // A new number has a deployment of its own, and until it is recorded nobody can say what served.
    const [next] = await w.start(A);
    expect(await w.record()).toMatchObject({ liveSince: null });
    expect(await w.finish([next!])).toMatchObject({ state: "restart", why: expect.stringContaining("the registry has no deployment for it") });
  });

  it("records no deployment once the lock is over", async () => {
    const w = await building("room:a");
    const [b] = await w.start(B);
    const l = await w.lease();
    w.clock.now += LEASE_MS;
    await expect(recordLive(w.exec, l, [b!], "d")).rejects.toThrow("no longer holds the deploy lock");
    expect(await w.record(B)).toMatchObject({ liveSince: null });
  });

  it("an answer that does not say it is an error, never \"no other version\"", async () => {
    const ask = (deployments: unknown, version: unknown = { resources: { bindings: [] } }, since = ["d1"]) =>
      servedVersions({ call: async (_: string, path: string) => (path.includes("/deployments") ? { deployments } : version) } as never, WORKER, since);
    const one = { id: "d1", versions: [{ version_id: "v1" }] };
    for (const none of [undefined, [], [{ id: "d1" }], [{ id: "d1", versions: [] }, one], [{ versions: one.versions }]]) await expect(ask(none)).rejects.toThrow("Cloudflare names no deployment in service, or no version of it");
    // Also one in between, which may have been without the index.
    for (const versions of [undefined, [], [{}]]) await expect(ask([{ ...one, id: "d3" }, { id: "d2", versions }, one])).rejects.toThrow("Cloudflare names no version of the deployment d2");
    for (const v of [null, {}, { resources: {} }, { resources: { bindings: "x" } }]) await expect(ask([one], v)).rejects.toThrow("version v1 of ember-chat-prod: no bindings in the answer");
    const [v1, v2] = ["v1", "v2"].map((id) => ({ id, builds: {}, serving: id === "v2" }));
    expect(await ask([{ id: "d2", versions: [{ version_id: "v2" }] }, one], undefined, ["d1", "d0", "d2"])).toEqual({ deployment: "d2", serving: [v2], versions: [[v2, v1], null, [v2]], doubts: [null, null, null] });
  });
});
