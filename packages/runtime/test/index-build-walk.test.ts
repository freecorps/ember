// The CLI's walk of a build (packages/cli/src/global-indexes.ts) against the real shards, index buckets, admin endpoints and a
// real D1 (docs/design/routing.md §3.7, #248): each side has its own tests, and this is the one history in which they were
// right by themselves and wrong together. Only Cloudflare's list of deployments is made up.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it } from "vitest";
import { defineSchema, defineTable, globalIndexesOf, mutation, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { dirTest } from "../src/directory.ts";
import type { EmberConfig } from "../src/index.ts";
import { handleIndexAdmin } from "../src/index-admin.ts";
import { shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

type Build = { id: string; name: string; build: number };
type Exec = (sql: string, ...params: unknown[]) => Promise<Array<Record<string, unknown>>>;
type Served = { deployment: string; versions: Array<{ id: string; builds: Record<string, number>; serving: boolean }> };
type Lease = { release(): Promise<void> };
/** What this file uses of the CLI, whose sources are of another TypeScript project. */
type Cli = {
  DeployLease: { acquire(exec: Exec, project: string, env: string, by: string): Promise<Lease> };
  startBuilds(o: object): Promise<Build[]>;
  recordLive(exec: Exec, lease: Lease, builds: Build[], deployment: string): Promise<void>;
  finishBuilds(o: object): Promise<{ state: string; why?: string }>;
  indexStatus(o: object): Promise<{ indexes: Array<{ state: string; stale: number; why: string[]; next: string | null }>; warnings: string[] }>;
  indexForget(o: object, shard: string, yes: boolean): Promise<boolean>;
  REGISTRY_DDL: readonly string[];
  migrateDirectoryRegistry(exec: Exec, o: { tables: boolean }): Promise<unknown>;
};
const cli = async (): Promise<Cli> => Object.assign({}, ...(await Promise.all(["global-indexes", "deploy-lease", "registry", "directory-registry", "index-commands"].map((m) => import(new URL(`../../cli/src/${m}.ts`, import.meta.url).href))))) as Cli;

const vars = env as unknown as { EMBER_GIDX: string | undefined; EMBER_DIRECTORY_SECRET: string | undefined; EMBER_REGISTRY: D1Database };
const people = (global: boolean) => defineSchema({ tables: { people: global ? defineTable({ email: v.string() }).index("by_email", ["email"], { global: true }) : defineTable({ email: v.string() }).index("by_email", ["email"]) } });
const INDEX = globalIndexesOf(people(true).manifest)[0]!;
type Db = { insert(t: string, d: unknown): string; delete(id: string): void; query(t: string): { collect(): Array<{ _id: string }> } };
const functions = {
  people: {
    put: mutation({ args: { email: v.string() }, handler: (ctx, a) => (ctx as unknown as { db: Db }).db.insert("people", a) }),
    clear: mutation({ args: {}, handler: (ctx) => { const { db } = ctx as unknown as { db: Db }; for (const d of db.query("people").collect()) db.delete(d._id); } }),
  },
};
const SHARDS = ["global:main", "org:walk-a", "org:walk-b", "org:walk-c"] as const;
const [, A, B, C] = SHARDS;

let served: Served;
/** Every object restarts with the version that names `builds`; null: one without the index. */
const deploy = async (builds: Build[] | null) => {
  const id = `v${served.versions.length + 1}`;
  const named = Object.fromEntries((builds ?? []).map((b) => [b.id, b.build]));
  served = { deployment: `d-${id}`, versions: [{ id, builds: named, serving: true }, ...served.versions.map((x) => ({ ...x, serving: false }))] };
  setEmberConfig({ ...config, schema: people(builds !== null), functions, triggers: undefined, app: undefined } as unknown as EmberConfig);
  vars.EMBER_GIDX = builds ? JSON.stringify(named) : undefined;
  await Promise.all(SHARDS.map(async (s) => {
    // It has been called before, so it has its name.
    await shardStub(s).status(s);
    await runInDurableObject(shardStub(s), (_i, x) => x.abort("test: a deploy")).catch(() => undefined);
  }));
};
const run = async (shard: string, fn: string, args: Record<string, unknown> = {}) => expect(await shardStub(shard).mutation(shard, `people:${fn}`, args as never, null)).toMatchObject({ ok: true });

/** Shards that answer 503. */
const down = new Set<string>();
const json = (b: unknown, status = 200) => Response.json(b, { status });
const error = (status: number, code: string, message: string) => json({ ok: false, error: { code, message } }, status);
const target = {
  url: "https://ember.example.test", adminToken: "admin",
  fetch: (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/capabilities")) return json({ ok: true, features: [], directory: { protocol: 1 } });
    if (url.pathname.endsWith("/inspect")) return json({ ok: true, shard: await shardStub(url.searchParams.get("shard")!).inspect() });
    const { shard } = JSON.parse(String(init.body)) as { shard?: string };
    if (shard && down.has(shard)) return error(503, "Unavailable", "busy");
    const r = await handleIndexAdmin(new Request(url, { method: "POST", body: String(init.body) }), url, { env: env as never, manifest: people(true).manifest, projections: [], refuseShard: async () => null, arm: (s) => shardStub(s).gidxArm(s), error, json });
    return r ?? error(404, "not_found", "no such endpoint");
  }) as typeof fetch,
};
const lookup = async (email: string) => {
  const r = (await (await target.fetch("https://ember.example.test/api/_ember/directory/lookup", { method: "POST", body: JSON.stringify({ index: "people.by_email", key: [email] }) })).json()) as { claimants: Array<{ shard: string }>; complete: boolean };
  return [r.claimants.map((c) => c.shard), r.complete];
};

beforeEach(() => {
  dirTest.layout = "buckets:128:inc-walk:born";
  vars.EMBER_DIRECTORY_SECRET = "directory-secret-of-the-tests";
  served = { deployment: "none", versions: [] };
});
afterEach(() => {
  dirTest.layout = undefined;
  vars.EMBER_DIRECTORY_SECRET = vars.EMBER_GIDX = undefined;
  down.clear();
  setEmberConfig(config);
});

it("a version without the index between two runs of the walk: its writes are never missing from a complete answer", async () => {
  const { DeployLease, startBuilds, recordLive, finishBuilds, REGISTRY_DDL, migrateDirectoryRegistry, indexStatus, indexForget } = await cli();
  const exec: Exec = async (sql, ...p) => (await vars.EMBER_REGISTRY.prepare(sql).bind(...p).all()).results as Array<Record<string, unknown>>;
  for (const ddl of REGISTRY_DDL) await exec(ddl);
  await migrateDirectoryRegistry(exec, { tables: false });
  await exec("INSERT INTO environments (project, env, worker, created_at, updated_at) VALUES ('app', 'prod', 'w', 0, 0)");
  for (const s of [A, B, C]) await exec("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES ('app', 'prod', ?, 'org', ?, 0)", s, s.slice(4));
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 100)));
  const start = async () => {
    const lease = await DeployLease.acquire(exec, "app", "prod", "deploy");
    try {
      return await startBuilds({ exec, lease, target, sleep, indexes: [{ id: INDEX.id, name: INDEX.name }] });
    } finally {
      await lease.release();
    }
  };
  /** `ember deploy`'s last step: from here on `served` is what came since. */
  const live = async (builds: Build[]) => {
    served = { deployment: "none", versions: [] };
    await deploy(builds);
    const lease = await DeployLease.acquire(exec, "app", "prod", "deploy");
    await recordLive(exec, lease, builds, served.deployment);
    await lease.release();
  };
  const lines: string[] = [];
  const command = { exec, project: "app", env: "prod", target, sleep, served: async (since: string[]) => ({ deployment: served.deployment, versions: since.map(() => served.versions) }), log: (l: string) => lines.push(l) };
  const finish = (builds: Build[], workingMs: number) => finishBuilds({ ...command, builds, workingMs });

  await deploy(null);
  await run(A, "put", { email: "old@example.test" });
  await run(B, "put", { email: "gone@example.test" });
  const builds = await start();
  await live(builds);
  down.add(C);
  // It stops at the last shard, and both others are done.
  await expect.poll(async () => (await finish(builds, 0)).why, { timeout: 15_000 }).toBe("1 shard is not done");
  expect(await exec("SELECT walk ->> 'after' AS after, walk ->> '$.failed' AS failed FROM gidx_builds")).toEqual([{ after: C, failed: JSON.stringify([C]) }]);

  // Somebody goes back to the version before, outside the CLI, and forth again.
  await deploy(null);
  await run(A, "put", { email: "new@example.test" });
  await run(B, "clear");
  await deploy(builds);
  down.clear();
  const again = await finish(builds, 15_000);
  // What this test is about: no answer may be complete without the key, whatever the walk said.
  expect(await lookup("new@example.test")).not.toEqual([[], true]);
  expect(await lookup("gone@example.test")).not.toEqual([[B], true]);
  expect(again).toMatchObject({ state: "restart", why: expect.stringContaining("served traffic without people.by_email") });

  const next = await start();
  expect(next[0]!.build).toBeGreaterThan(builds[0]!.build);
  await live(next);
  // Stopped half way again, but the next deployment names this build: the walk goes on, and what a shard that was done wrote meanwhile is there.
  down.add(C);
  await expect.poll(async () => (await finish(next, 0)).why, { timeout: 15_000 }).toBe("1 shard is not done");
  await run(A, "put", { email: "between@example.test" });
  await deploy(next);
  // The deploy may have stopped it before that key was sent: the next call sends it, and with none its alarm, up to 30 s later.
  await shardStub(A).status(A);
  await run(B, "put", { email: "after@example.test" });
  down.clear();
  expect(await finish(next, 15_000)).toEqual({ state: "ready", shards: 2 });
  // Its last call of each lane says that nothing more comes, a moment after the shard is done.
  await expect.poll(() => lookup("nobody@example.test"), { timeout: 5_000 }).toEqual([[], true]);
  await expect.poll(async () => [await lookup("between@example.test"), await lookup("after@example.test")], { timeout: 5_000 }).toEqual([[[A], true], [[B], true]]);
  await expect.poll(async () => [await lookup("old@example.test"), await lookup("new@example.test"), await lookup("gone@example.test")], { timeout: 5_000 }).toEqual([[[A], true], [[A], true], [[], true]]);

  // What the operator's commands see of the same objects (index-commands.ts).
  expect(await indexStatus(command)).toMatchObject({ warnings: [], indexes: [{ state: "complete", why: [], next: null }] });
  const forget = { ...command, known: async () => [...SHARDS] };
  await expect(indexForget(forget, A, true)).rejects.toThrow("answers and has rows of people.by_email");
  expect(await lookup("old@example.test")).toEqual([[A], true]);
  await run(A, "clear");
  // (It refuses while the shard still has the change to send, which it does in the background.)
  await expect.poll(async () => (await shardStub(A).inspect()).globalIndexes?.map((x) => x.waiting), { timeout: 5_000 }).toEqual([0]);
  expect(await indexForget(forget, A, true)).toBe(true);
  expect(lines.at(-1)).toContain("deleted from every index bucket");
  expect(await lookup("old@example.test")).toEqual([[], true]);

  // Once more, with every bucket `ready`: complete answers miss what was written meanwhile until a command looks.
  await deploy(null);
  await run(B, "put", { email: "late@example.test" });
  await deploy(next);
  expect((await indexStatus(command)).indexes).toMatchObject([{ state: "incomplete", stale: 128, why: [expect.stringContaining("a rollback")], next: "ember deploy --env prod" }]);
  expect(await finish(next, 15_000)).toMatchObject({ state: "restart", lookups: expect.stringContaining("Lookups of people.by_email are incomplete until the next deploy") });
  expect((await lookup("late@example.test"))[1]).toBe(false);
}, 60_000);
