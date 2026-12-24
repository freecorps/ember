// The world of the tests of global indexes' builds and commands (#248 slice 2c): the fake Cloudflare account and its node:sqlite
// D1, with a Worker whose index buckets are the engine's own (`GidxBucket`) and whose shards say what each test makes them say.
import { DeployLease } from "../src/deploy-lease.ts";
import { type BuildRun, finishBuilds, type GidxArmAnswer, type IndexBuild, type IndexRef, readBuilds, recordLive, recordRemoval, servedVersions, startBuilds } from "../src/global-indexes.ts";
import { D1Registry } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";
import { fakeIndexBuckets } from "./fake-index-buckets.ts";

export const N = 128;
export const WORKER = "ember-chat-prod";
const BASE = `https://${WORKER}.acme.workers.dev`;
export const A = { id: "a".repeat(16), name: "orders.by_ref" };
export const B = { id: "b".repeat(16), name: "users.by_email" };
export const START = Date.UTC(2026, 11, 1);
export const seconds = START / 1000;

export async function world() {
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
    /** The live version's global indexes. */
    indexes: [A] as Array<{ id: string; name: string }>,
    projections: [] as Array<{ id: string; name: string; shard: string; version: number; to?: string }>,
    /** What `global:main` says of their tables. */
    targets: undefined as object[] | null | undefined,
    /** What the shards say of those. */
    owed: (_shard: string): object[] => [],
    /** Instead of the Worker's answer to a lookup. */
    lookup: (_: Record<string, unknown>): object => ({ claimants: [], cursor: null, complete: true }),
    api: {} as Record<string, () => unknown>, features: [] as string[],
    /** Shards with a row in the table of each of those indexes, how many changes each has to send, those that do not answer, and those that say nothing of their indexes. */
    rows: new Set<string>(), waiting: 0, down: new Set<string>(), mute: new Set<string>(),
    /** The version of the last deploy from here. */
    since: "",
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.slice("/api/_ember/".length);
    if (path === "capabilities") return Response.json({ ok: true, level: 45, features: live.features, directory: { protocol: 1 } });
    if (live.api[path]) return Response.json(live.api[path]());
    if (path === "inspect") {
      const shard = new URL(String(input)).searchParams.get("shard")!;
      if (live.down.has(shard)) return Response.json({ ok: false, error: { code: "Unavailable", message: "no answer" } }, { status: 503 });
      return Response.json({ ok: true, shard: { globalIndexes: live.mute.has(shard) ? [] : live.indexes.map((i) => ({ index: i.name, rows: live.rows.has(shard), waiting: live.waiting })), projections: live.owed(shard), ...(shard === "global:main" ? { projectionTargets: live.targets } : {}) } });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (path === "directory/arm") {
      live.asked.push(body.shard);
      const a = await (live.done[body.shard] ?? live.others)();
      return a instanceof Response ? a : Response.json({ ok: true, shard: body.shard, done: {}, refused: null, ...a });
    }
    // As the Worker does without the layout secret: whoever asks for a bucket gets this first.
    if (path.startsWith("directory/") && (await live.done["global:main"]?.() as Partial<GidxArmAnswer> | undefined)?.blocked === "layout_secret") return Response.json({ ok: false, error: { code: "not_bucketed", message: "its layout secret (EMBER_DIR_LAYOUT) is missing" } }, { status: 409 });
    if (path === "directory/lookup") return Response.json({ ok: true, ...live.lookup(body) });
    if (path !== "directory/buckets") return Response.json({ ok: false }, { status: 404 });
    return buckets.answer(body, { get check() { return live.check; }, indexes: live.indexes, projections: live.projections });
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
  const start = async (...indexes: Array<IndexRef & { above?: number }>): Promise<IndexBuild[]> => {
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
export const map = (builds: IndexBuild[]) => Object.fromEntries(builds.map((b) => [b.id, b.build]));
/** One build of A whose version is live and whose shards are done with it. */
export async function building(...names: string[]) {
  const w = await world();
  await w.shards(...names);
  const builds = await w.start(A);
  await w.deployed(builds);
  return { ...w, builds, build: builds[0]!.build };
}
