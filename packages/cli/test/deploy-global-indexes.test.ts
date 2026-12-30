// `ember deploy` and global indexes (#248 slice 2c2, docs/design/routing.md §3.7): two versions for a new build, `ready` taken
// back before a version without the index, and what a rollback or a killed deploy leaves. Against the fake Cloudflare
// account; its Worker answers with the engine's own index buckets, as the version that Cloudflare says is live.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineProjection, defineSchema, defineTable, globalIndexesOf, type ProjectionManifest, v } from "@freecorps/ember-server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { projectionRuntimeProblem } from "../src/build.ts";
import { type EmberConfigFile, projectFrom, validateConfig } from "../src/config.ts";
import { DeployLease, LEASE_MS } from "../src/deploy-lease.ts";
import { deploy, deployExitCode, type DeployOptions } from "../src/deploy/index.ts";
import { outcomeLines } from "../src/deploy/global-indexes.ts";
import { readBuilds } from "../src/global-indexes.ts";
import { fakeAccount } from "./fake-account.ts";
import { fakeIndexBuckets } from "./fake-index-buckets.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `deploy-gidx-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const WORKER = "ember-chat-prod";
const N = 32;
const ORDERS = "orders.by_ref", USERS = "users.by_email";
const table = (field: string, global: boolean) => defineTable({ [field]: v.string() }).index(`by_${field}`, [field], global ? { global: true } : {});
const schemaOf = (...names: string[]) => defineSchema({ tables: { orders: table("ref", names.includes(ORDERS)), users: table("email", names.includes(USERS)) } as never }).manifest;
const ids = Object.fromEntries(globalIndexesOf(schemaOf(ORDERS, USERS)).map((i) => [i.name, i.id]));
const A = ids[ORDERS]!, B = ids[USERS]!;

let n = 0;
async function world(extra: Partial<EmberConfigFile> = {}) {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} }, ...extra });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config));
  const clock = { now: Date.UTC(2026, 11, 1) };
  const cf = fakeAccount({ namespaces: true, versions: true, d1Now: () => clock.now });
  const buckets = fakeIndexBuckets(N);
  /** What happens, in order: versions put in service and operations in the buckets. */
  const events: string[] = [];
  const live = {
    indexes: [] as Array<{ id: string; name: string }>, projections: [] as readonly ProjectionManifest[],
    arm: (): object | Response => ({}), migrated: true, check: "check",
    /** Whether the shards have this version's schema, as `--wait` asks. */
    ready: () => true,
    /** `.due()` bindings that every version has, and the shards asked to arm for them. */
    due: [] as string[], armed: [] as string[],
    /** The checkout's code: the bundle's hash is of it. */
    code: "export default { fetch() { return new Response('ok') } }",
    /** With local auth: the Worker answers its keys. */
    jwks: false,
    /** Instead of Cloudflare's answer to a call that puts a version in service. */
    onLive: null as null | ((apply: () => Promise<Response>) => Promise<Response>),
    /** What Cloudflare lists instead of its deployments, the newest first. */
    list: null as null | ((all: unknown[]) => unknown[]),
  };
  const buildsOf = (id: string): Record<string, number> => JSON.parse((cf.versionsOf.get(WORKER)?.get(id) as Array<{ name: string; text?: string }> | undefined)?.find((b) => b.name === "EMBER_GIDX")?.text ?? "{}");
  const serving = () => (cf.history.get(WORKER)?.[0]?.versions ?? []).map((x) => x.version_id);
  const nameOf = (id: string) => (id === A ? "orders" : id === B ? "users" : id === SUMMARY ? "summary" : id);
  const named = (o: Record<string, number>) => Object.entries(o).map(([id, build]) => `${nameOf(id)}=${build}`).join(" ") || "none";
  let shown: string | undefined;
  buckets.before = (b) => { for (const o of b.ops) if (b.from === 0) events.push(`${o.op} ${nameOf(o.index)}`); };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === "https://api.cloudflare.com") {
      const goes = init?.method === "PUT" && url.pathname.endsWith(`/scripts/${WORKER}`) || init?.method === "POST" && url.pathname.endsWith("/deployments");
      const apply = () => cf.fetchImpl(input, init);
      const r = goes && live.onLive ? await live.onLive(apply) : await apply();
      // As Cloudflare does: a secret written alone is a version and a deployment of its own.
      if (init?.method === "PUT" && url.pathname.endsWith("/secrets") && serving().length) outside(copyOf(serving()[0]!));
      if (live.list && r.ok && (init?.method ?? "GET") === "GET" && url.pathname.endsWith("/deployments")) {
        const x = (await r.json()) as { result: { deployments: unknown[] } };
        return Response.json({ ...x, result: { deployments: live.list(x.result.deployments) } });
      }
      const now = cf.history.get(WORKER)?.[0];
      if (goes && now && serving().join() !== shown) events.push(`live ${serving().map((id) => named(buildsOf(id))).join(" + ")}`), (shown = serving().join());
      return r;
    }
    if (!serving().length) return Response.json({}, { status: 404 });
    if (live.jwks && url.pathname === "/api/auth/jwks") return Response.json({ keys: [{ kid: "k1", kty: "OKP", crv: "Ed25519", x: "AAAA" }] });
    const path = url.pathname.slice("/api/_ember/".length);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === "directory/buckets") return buckets.answer(body, { indexes: live.indexes, check: live.check, projections: [...live.projections] });
    if (path === "directory/arm") {
      const builds = buildsOf(serving()[0]!);
      const own = live.arm();
      if (own instanceof Response) return own;
      return Response.json({ ok: true, shard: body.shard, refused: null, done: Object.fromEntries([...live.indexes, ...live.projections].map((i) => [i.id, builds[i.id] ?? 0])), ...own });
    }
    if (path === "due/arm") return live.armed.push(body.shard), Response.json({ ok: true, shard: body.shard, bindings: live.due, armed: null, refused: null });
    if (path === "status") {
      const no = live.migrated ? null : { at: 0, fromVersion: null, toVersion: "f".repeat(64), code: "MigrationRefused", message: "no" };
      return Response.json({ ok: true, expectedVersion: "f".repeat(64), shards: [{ shard: "global:main", expectedVersion: "f".repeat(64), schemaVersion: "f".repeat(64), ready: !no && live.ready(), staged: [], migrationError: no, lastMigrationError: no, version: 1, databaseSize: 0 }] });
    }
    const pinned = /="(.+)"/.exec(new Headers(init?.headers).get("cloudflare-workers-version-overrides") ?? "")?.[1];
    if (pinned) return Response.json({ ok: true, features: [], version: pinned, directory: { layout: "buckets", n: N, protocol: 1 } });
    return Response.json({ ok: true, features: [], directory: { protocol: 1 } }, { status: path === "capabilities" ? 200 : 404 });
  }) as typeof fetch;
  const sql = (q: string, ...p: Array<string | number | null>) => [...cf.dbs.values()][0]!.db.prepare(q).all(...p) as Array<Record<string, unknown>>;
  const exec = async (q: string, ...p: unknown[]) => sql(q, ...(p as string[]));
  /** Puts a version in service from outside this CLI. */
  const outside = (id: string) => cf.deployNow(WORKER, [{ version_id: id, percentage: 100 }]);
  const copyOf = (id: string) => cf.addVersion(WORKER, cf.versionsOf.get(WORKER)!.get(id) as unknown[]);
  const lines: string[] = [];
  const run = async (names: string[], o: Partial<DeployOptions> = {}, projections: readonly ProjectionManifest[] = []) => {
    const plain = schemaOf(...names);
    const schema = live.due.length ? { ...plain, tables: { ...plain.tables, tasks: { indexes: [], due: live.due.map((binding) => ({ index: "by_at", field: "at", batch: 100, fn: "t:due", binding })) } } } as unknown as typeof plain : plain;
    events.length = lines.length = buckets.calls.length = live.armed.length = 0;
    live.projections = projections;
    live.indexes = globalIndexesOf(schema).map(({ id, name }) => ({ id, name }));
    clock.now += 1_000;
    return deploy(projectFrom(dir, config), {
      env: "prod", token: "t", accountId: "acc", fetch: fetchImpl, sleep: async (ms) => void (clock.now += ms), adminToken: "admin", log: (l) => lines.push(l),
      prebuilt: { build: { code: live.code, entry: "entry.mjs", outFile: "index.js", bytes: live.code.length, sha256: createHash("sha256").update(live.code).digest("hex"), auth: live.jwks ? { kind: "local", project: "chat", syncShard: "global:main" } : null, directoryProtocol: 1, globalIndexes: 1, dueIndexes: 1, projections: 1 }, hasCrons: false, schemaVersion: "f".repeat(64), schema: schema as never, projections },
      ...o,
    });
  };
  const record = async (id = A) => (await readBuilds(exec, "chat", "prod")).get(id);
  const said = () => lines.filter((l) => /global indexes|projections/.test(l)).join("\n");
  return { cf, clock, buckets, events, live, lines, said, run, record, exec, sql, outside, copyOf, serving, buildsOf };
}
const summary = (o: { version?: number; value?: object; shard?: string } = {}): ProjectionManifest =>
  defineProjection("summary", { from: ["orders"] as never, shard: o.shard ?? "org", version: o.version ?? 1, value: v.object((o.value ?? { n: v.number() }) as { n: ReturnType<typeof v.number> }), map: () => ({ n: 1 }) }).manifest;
const SUMMARY = summary().id;
const deployed = (events: string[]) => events.filter((e) => e.startsWith("live"));

describe("a deploy that adds a global index", () => {
  it("goes live twice: the buckets hear of the build between the two, and `ready` comes last", async () => {
    const w = await world();
    const r = await w.run([ORDERS]);
    const build = (await w.record())!.build;
    expect(w.events).toEqual(["live none", "announce orders", `live orders=${build}`, "announce orders", "ready orders"]);
    expect(w.said()).toContain("this deploy goes live twice, with the same code");
    expect(w.said()).toContain("orders.by_ref: complete");
    expect(w.buckets.ready(A, build)).toBe(N);
    expect(r.indexes).toMatchObject({ kept: [], built: [{ id: A, build }], removed: [], outcome: { state: "ready" } });
    expect(r.versionId).toBe(w.serving()[0]);
    expect(w.sql("SELECT version_id, deploy_op FROM environments")).toEqual([{ version_id: r.versionId, deploy_op: null }]);
    // Generated once, and in no output.
    const secret = w.cf.secretsOf(WORKER).get("EMBER_DIRECTORY_SECRET")!;
    expect(secret.length).toBeGreaterThan(40);
    expect(JSON.stringify([r, w.lines])).not.toContain(secret);
  });

  it("the next one goes live once, with the same build and secret, and tells the buckets nothing", async () => {
    const w = await world();
    await w.run([ORDERS]);
    const secret = w.cf.secretsOf(WORKER).get("EMBER_DIRECTORY_SECRET");
    const { build } = (await w.record())!;
    const r = await w.run([ORDERS]);
    expect(w.events).toEqual([`live orders=${build}`]);
    expect(r.indexes).toMatchObject({ kept: [{ id: A, build }], built: [] });
    expect(w.cf.secretsOf(WORKER).get("EMBER_DIRECTORY_SECRET")).toBe(secret);
    expect(w.said()).toBe("");
  });

  it("builds only the index that is new", async () => {
    const w = await world();
    await w.run([ORDERS]);
    const a = (await w.record())!.build;
    await w.run([ORDERS, USERS]);
    const b = (await w.record(B))!.build;
    expect(w.events).toEqual([`live orders=${a}`, "announce users", `live orders=${a} users=${b}`, "announce users", "ready users"]);
    expect(w.buckets.ready(A, a)).toBe(N);
  });

  it("says nothing and takes no lock in an environment that never had one", async () => {
    const w = await world();
    const r = await w.run([]);
    expect(r).not.toHaveProperty("indexes");
    expect([w.said(), w.buckets.calls, w.cf.secretsOf(WORKER).has("EMBER_DIRECTORY_SECRET")]).toEqual(["", [], false]);
  });

  it("the checks run for both: a refused migration stops before the second", async () => {
    const w = await world();
    w.live.migrated = false;
    await expect(w.run([ORDERS], { wait: { timeoutMs: 1_000, intervalMs: 100 } })).rejects.toThrow("Schema migration refused");
    expect(w.events).toEqual(["live none"]);
    w.live.migrated = true;
    await w.run([ORDERS], { wait: { timeoutMs: 1_000, intervalMs: 100 } });
    expect(w.lines.filter((l) => l.startsWith("waiting for shards"))).toHaveLength(2);
  });
});

describe("a deploy that ends between its two versions", () => {
  it.each([
    ["the announcement does not reach a bucket", (w: Awaited<ReturnType<typeof world>>) => void w.buckets.dead.add(7), "did not answer (7)"],
    ["Cloudflare refuses the second version", (w: Awaited<ReturnType<typeof world>>) => void (w.live.onLive = async (apply) => (w.serving().length ? Response.json({ success: false, errors: [{ code: 1, message: "no" }] }, { status: 400 }) : apply())), "[1] no"],
  ])("%s: the app is live, and the next deploy goes on without a flag", async (_, broken, why) => {
    const w = await world();
    broken(w);
    const e = (await w.run([ORDERS]).catch((x: Error) => x)) as Error;
    expect(e.message).toContain("the new code is live and works, but orders.by_ref has no build yet");
    expect(e.message).toContain(why);
    expect(deployed(w.events)).toEqual(["live none"]);
    expect(w.sql("SELECT version_id, deploy_op FROM environments")).toEqual([{ version_id: w.serving()[0], deploy_op: null }]);
    w.buckets.dead.clear();
    w.live.onLive = null;
    expect((await w.run([ORDERS])).indexes?.outcome).toMatchObject({ state: "ready" });
  });
});

describe("projections", () => {
  it("one is built as an index is, without a secret; the next deploy keeps the build", async () => {
    const w = await world();
    const r = await w.run([], {}, [summary()]);
    const { build, projection } = (await w.record(SUMMARY))!;
    expect(w.events).toEqual(["live none", "announce summary", `live summary=${build}`, "announce summary", "ready summary", "inspect summary"]);
    expect(projection).toEqual({ version: 1, shard: "org", shapes: { 1: summary().digest } });
    expect(w.cf.secretsOf(WORKER).has("EMBER_DIRECTORY_SECRET")).toBe(false);
    expect(w.buckets.bucket(0).inspect(SUMMARY)).toMatchObject({ build, ready: build, check: "" });
    expect(r.indexes).toMatchObject({ built: [{ id: SUMMARY, name: "summary", build }], outcome: { state: "ready" } });
    expect(w.said()).toContain("  projections: summary: complete");
    expect(w.said()).toContain("Until the build ends, every answer says complete: false");
    expect(w.said()).not.toContain("global index");
    await w.run([], {}, [summary()]);
    expect([w.events, w.said()]).toEqual([[`live summary=${build}`], ""]);
  });

  it("beside a global index, which alone needs the secret; taken out, it is told before the version without it, and its rows go", async () => {
    const w = await world();
    await w.run([ORDERS], {}, [summary()]);
    const [orders, was] = [(await w.record())!, (await w.record(SUMMARY))!];
    expect(w.said()).toContain("  global indexes and projections: orders.by_ref, summary: complete");
    expect([orders.check, was.check, w.buckets.bucket(0).inspect(A)!.check, w.buckets.bucket(0).inspect(SUMMARY)!.check]).toEqual(["check", null, "check", ""]);
    w.live.check = "another secret";
    await w.run([ORDERS], {}, [summary()]);
    // The index's entries cannot be read any more. The projection's rows can.
    expect(w.said()).toContain("orders.by_ref is built: EMBER_DIRECTORY_SECRET changed");
    expect(w.said()).not.toContain("summary is built");
    const r = await w.run([ORDERS]);
    expect(w.events).toEqual(["withdraw summary", `live orders=${(await w.record())!.build}`, "remove summary"]);
    expect(r.indexes).toMatchObject({ removed: ["summary"], built: [] });
    expect(w.said()).toContain("summary is not in the app any more");
  });

  it("another `version` is another build, a lower one too", async () => {
    const w = await world();
    await w.run([], {}, [summary()]);
    for (const version of [2, 1]) {
      const { build } = (await w.record(SUMMARY))!;
      await w.run([], {}, [summary({ version })]);
      expect(w.said()).toContain(`summary is built: its version is ${version}, and its last build is of version ${3 - version}`);
      expect(w.events.slice(0, 2)).toEqual(["withdraw summary", "live none"]);
      expect((await w.record(SUMMARY))!).toMatchObject({ projection: { version } });
      expect((await w.record(SUMMARY))!.build).toBeGreaterThan(build);
    }
  });

  it("another shape under a version that was built here is refused, whatever came between, and nothing is uploaded", async () => {
    const w = await world();
    const other = { value: { n: v.number(), plan: v.string() } };
    await w.run([], {}, [summary()]);
    const live = w.serving();
    const refused = /projection summary: its value, from, shard or orderBy is not what version 1 had when it was built here\. Raise version to 2, .*nothing was uploaded/;
    for (const shape of [other, { shard: "team" }]) await expect(w.run([], {}, [summary(shape)])).rejects.toThrow(refused);
    await expect(w.run([], { rebuildIndexes: ["summary"] }, [summary(other)])).rejects.toThrow(/Raise version to 2/);
    expect([w.events, w.serving()]).toEqual([[], live]);
    await w.run([], {}, [summary({ ...other, version: 2 })]);
    expect((await w.record(SUMMARY))!.projection).toMatchObject({ version: 2, shapes: { 1: summary().digest, 2: summary(other).digest } });
    await expect(w.run([], {}, [summary({ version: 2 })])).rejects.toThrow(/version 2 had.*Raise version to 3/);
    // The code of before goes back.
    await w.run([]);
    await w.run([], {}, [summary()]);
    expect((await w.record(SUMMARY))!.projection!.version).toBe(1);
  });

  it("a build that ended with shards whose `map` fails is not called complete, and --rebuild-index exits 1", async () => {
    const w = await world();
    const failing = (version: number, ...shards: string[]) => {
      const build = Number(w.buildsOf(w.serving()[0]!)[SUMMARY]);
      const at = w.buckets.projections(3);
      for (const shard of shards) {
        const call = { proj: SUMMARY, shard, build, version, v: w.clock.now, says: "failing" as const };
        const r = at.receive({ ...call, nonce: "a", was: null }, 0);
        if (!r.ok && r.why === "held") at.receive({ ...call, nonce: "b", was: r.nonce }, 0);
      }
    };
    w.live.arm = () => (failing(1, "org:a", "org:b"), {});
    const run = () => w.run([], { rebuildIndexes: ["summary"] }, [summary()]);
    await w.run([], {}, [summary()]);
    expect(w.said()).toContain("  warning: projections: summary is built, but `map` fails in org:a, org:b, which have no row of this version: every list says complete: false until it works there. ember index status --env prod says more");
    expect(w.said()).not.toContain("summary: complete");
    const r = await run();
    expect(r.indexes!.outcome).toMatchObject({ state: "ready", rowless: [{ name: "summary", shards: ["org:a", "org:b"] }] });
    expect([deployExitCode(r, ["summary"]), deployExitCode(r)]).toEqual([1, 0]);
    // An index that was built with it is complete.
    const both = await w.run([ORDERS], { rebuildIndexes: ["summary"] }, [summary()]);
    expect(w.said()).toMatch(/global indexes: orders\.by_ref: complete.*\n  warning: projections: summary is built, but/);
    expect([deployExitCode(both, [ORDERS]), deployExitCode(both, [ORDERS, "summary"])]).toEqual([0, 1]);
    // Nobody can say.
    w.live.arm = () => ({});
    w.buckets.before = (b) => void (b.ops[0]?.op === "inspect" && w.buckets.dead.add(5));
    expect(deployExitCode(await run(), ["summary"])).toBe(1);
    expect(w.said()).toContain("nobody could say whether `map` fails in a shard (1 of 32 index buckets did not answer: index bucket 5: no answer)");
  });

  it("the buckets hear of the build of a `version` once the Worker answers with that version", async () => {
    const w = await world();
    await w.run([], {}, [summary()]);
    const [was, next] = [summary(), summary({ version: 2 })];
    let since: number | null = null;
    const at: number[] = [];
    w.live.onLive = async (apply) => { const r = await apply(); if (since === null) (since = w.clock.now), (w.live.projections = [was]); return r; };
    w.buckets.before = (b) => {
      if (since !== null && w.clock.now >= since + 1_500) w.live.projections = [next];
      if (b.ops[0]?.op === "announce") at.push(w.live.projections[0]!.version);
    };
    await w.run([], {}, [next]);
    expect(at.length).toBeGreaterThan(0);
    expect(new Set(at)).toEqual(new Set([2]));
  });

  it("a registry that lost its rows is no reason to leave a projection's in the buckets: the version in service names the build", async () => {
    const w = await world();
    await w.run([], {}, [summary()]);
    const { build } = (await w.record(SUMMARY))!;
    expect(w.buckets.ready(SUMMARY, build)).toBe(N);
    w.sql("DELETE FROM gidx_builds"), w.sql("DELETE FROM proj_versions");
    // The Worker in service has the name.
    Object.defineProperty(w.live, "projections", { get: () => (w.buildsOf(w.serving()[0]!)[SUMMARY] ? [summary()] : []), set: () => {} });
    const r = await w.run([]);
    expect(w.events).toEqual(["withdraw summary", "live none", "remove summary"]);
    expect(r.indexes).toMatchObject({ removed: ["summary"], built: [] });
    expect(w.said()).toContain("  projections: summary is not in the app any more");
    expect(w.buckets.ready(SUMMARY, build)).toBe(0);
    // One that has none goes live also when Cloudflare does not say it.
    const none = await world();
    await none.run([]);
    none.live.list = () => [];
    expect(await none.run([])).not.toHaveProperty("indexes");
    expect(none.lines.join("\n")).toContain("warning: nobody could say whether the version in service has a projection");
  });

  it("what a deploy does not allow is said for it: --gradual, the global layout, a runtime without them, and a name to rebuild that is not there", async () => {
    const w = await world();
    await expect(w.run([], { rebuildIndexes: ["other"] }, [summary()])).rejects.toThrow("the app has no global index or projection other (it has summary)");
    await w.run([]);
    await expect(w.run([], { gradual: 10 } as never, [summary()])).rejects.toThrow(/builds summary, and while two versions share the traffic a projection is complete in neither/);
    expect(projectionRuntimeProblem([summary()], null)).toContain("does not keep them");
    expect([projectionRuntimeProblem([summary()], 1), projectionRuntimeProblem([], null)]).toEqual([null, null]);
    await w.run([], {}, [summary()]);
    const { build } = (await w.record(SUMMARY))!;
    await w.run([], { rebuildIndexes: ["summary"] }, [summary()]);
    expect((await w.record(SUMMARY))!.build).toBeGreaterThan(build);
  });
});

describe("--rebuild-index", () => {
  it("gives the index a new build through both versions of an ordinary deploy, whatever code that is, and leaves the others' alone", async () => {
    const w = await world();
    await w.run([ORDERS, USERS]);
    const [orders, users] = [(await w.record())!, (await w.record(B))!];
    w.live.code = "export default { fetch() { return new Response('new') } }";
    const r = await w.run([ORDERS, USERS], { rebuildIndexes: [ORDERS] });
    expect(w.said()).toContain("orders.by_ref is built: --rebuild-index asked for it");
    expect(deployed(w.events)).toHaveLength(2);
    expect(r.indexes).toMatchObject({ kept: [{ id: B, build: users.build }], built: [{ id: A }], removed: [], outcome: { state: "ready" } });
    expect((await w.record())!.build).toBeGreaterThan(orders.build);
    expect(w.buckets.ready(A, (await w.record())!.build)).toBe(N);
    expect((await w.record(B))!.build).toBe(users.build);
    expect([deployExitCode(r, [ORDERS]), deployExitCode(r, [ORDERS, USERS]), deployExitCode(r)]).toEqual([0, 1, 0]);
  });

  it("an index that the schema does not have is refused before anything is uploaded, in a dry run and without any index too", async () => {
    const w = await world();
    await w.run([ORDERS]);
    const calls = w.cf.calls.length;
    for (const dryRun of [false, true]) await expect(w.run([ORDERS], { rebuildIndexes: [ORDERS, USERS], dryRun })).rejects.toThrow("--rebuild-index: the schema has no global index users.by_email (it has orders.by_ref); nothing was uploaded");
    expect(w.cf.calls.length).toBe(calls);
    const none = await world();
    await expect(none.run([], { rebuildIndexes: [ORDERS] })).rejects.toThrow("(it has none)");
    expect(none.serving()).toEqual([]);
    expect(deployExitCode(await w.run([ORDERS], { rebuildIndexes: [ORDERS], dryRun: true }), [ORDERS])).toBe(0);
  });

  it("exits 1 when the index is not complete at the end, also when the build stopped with an error or no shard could be asked", async () => {
    const w = await world();
    await w.run([ORDERS]);
    const code = async (o: Partial<DeployOptions> = {}) => deployExitCode(await w.run([ORDERS], { rebuildIndexes: [ORDERS], ...o }), [ORDERS]);
    w.live.arm = () => ({ done: { [A]: 0 }, refused: { code: "MigrationRefused", message: "no" } });
    expect(await code()).toBe(1);
    w.live.arm = () => Response.json({ ok: false, error: { code: "unauthorized", message: "bad token" } }, { status: 401 });
    const r = await w.run([ORDERS], { rebuildIndexes: [ORDERS] });
    expect(w.said()).toContain("stopped (");
    expect(r.indexes!.outcome).toMatchObject({ state: "incomplete" });
    expect(deployExitCode(r, [ORDERS])).toBe(1);
    w.live.arm = () => ({});
    expect(await code()).toBe(0);
  });
});

describe("--require-indexes", () => {
  const codes = (r: Parameters<typeof deployExitCode>[0]) => [deployExitCode(r), deployExitCode(r, [], true)];

  it("exits 1 when any index or projection is not complete at the end; without it the deploy only warns, and names the command that goes on", async () => {
    const w = await world();
    w.live.arm = () => ({ done: { [A]: 0 }, refused: { code: "MigrationRefused", message: "no" } });
    const first = await w.run([ORDERS]);
    expect(first.indexes).toMatchObject({ open: [ORDERS] });
    expect(codes(first)).toEqual([0, 1]);
    expect(w.lines.join("\n")).toContain("ember index ready --env prod goes on where this stopped, and so does the next deploy");
    // A later deploy that builds nothing: the index of the one before is still open. The walk itself fails.
    w.live.arm = () => Response.json({ ok: false, error: { code: "unauthorized", message: "bad token" } }, { status: 401 });
    const second = await w.run([ORDERS]);
    expect(second.indexes).toMatchObject({ built: [], open: [ORDERS] });
    expect(codes(second)).toEqual([0, 1]);
    expect(w.said()).toMatch(/stopped \(.*ember index ready --env prod goes on from there, and so does the next deploy/);
    w.live.arm = () => ({});
    for (const r of [await w.run([ORDERS]), await w.run([ORDERS]), await w.run([ORDERS], { dryRun: true })]) {
      expect(r.indexes?.open).toBeUndefined();
      expect(codes(r)).toEqual([0, 0]);
    }
    expect(codes(await w.run([]))).toEqual([0, 0]);
  });
});

describe("a deploy that removes a global index", () => {
  it("takes `ready` back before the version without it, and deletes the entries after", async () => {
    const w = await world();
    await w.run([ORDERS]);
    const { build } = (await w.record())!;
    w.buckets.before = ((was) => (b) => { was?.(b); if (b.ops[0]?.op === "remove") expect(w.buckets.ready(A, build)).toBe(0); })(w.buckets.before);
    const r = await w.run([]);
    expect(w.events).toEqual(["withdraw orders", "live none", "remove orders"]);
    expect(r.indexes).toMatchObject({ removed: [ORDERS] });
    const gone = (await w.record())!;
    expect(gone.removed).toBeGreaterThan(build);
    expect(gone.erased).toBe(gone.removed);
    // Back again: another build, above the removal.
    await w.run([ORDERS]);
    expect((await w.record())!.build).toBeGreaterThan(gone.removed);
    expect(deployed(w.events)).toHaveLength(2);
  });

  it("stops when a bucket cannot be told, and names the index, the bucket, the flag and the risk", async () => {
    const w = await world();
    await w.run([ORDERS]);
    const { build } = (await w.record())!;
    const before = w.serving();
    w.buckets.dead.add(9);
    const e = (await w.run([]).catch((x: Error) => x)) as Error;
    for (const part of ["orders.by_ref could not be marked incomplete", "1 index bucket (9) did not answer", "Nothing went live", "--allow-stale-lookups", "may say that nobody has the key when somebody has"]) expect(e.message).toContain(part);
    expect(w.serving()).toEqual(before);
    expect(w.sql("SELECT deploy_op FROM environments")).toEqual([{ deploy_op: null }]);

    await w.run([], { allowStaleLookups: true });
    expect(deployed(w.events)).toEqual(["live none"]);
    // The bucket still says ready for the old build. Its number is spent, so the index that comes back asks for another.
    expect(w.buckets.ready(A, build)).toBe(1);
    expect((await w.record())!).toMatchObject({ erased: 0 });
    w.buckets.dead.clear();
    await w.run([ORDERS]);
    expect((await w.record())!.build).toBeGreaterThan((await w.record())!.removed);
    expect(w.buckets.ready(A, build)).toBe(0);
  });

  it("one that then does not go live says that the index is incomplete in the version in service", async () => {
    const w = await world();
    await w.run([ORDERS]);
    const told = "orders.by_ref was already marked incomplete for this deploy: until the next ember deploy, which builds it again if the schema has it, no lookup of it is complete in the version in service either";
    w.cf.failDeployments = 1;
    await expect(w.run([ORDERS])).rejects.toThrow(/deployment failed$/);
    w.cf.failDeployments = 1;
    await expect(w.run([])).rejects.toThrow(told);
    await w.run([ORDERS]);
    w.buckets.dead.add(7);
    await expect(w.run([])).rejects.toThrow(told);
    // Not once a version of the deploy is live, whose own message says what it lacks.
    w.buckets.dead.clear();
    w.live.check = "other";
    let calls = 0;
    w.live.onLive = async (apply) => (++calls === 2 ? Response.json({ success: false, errors: [{ code: 1, message: "no" }] }, { status: 400 }) : apply());
    const e = (await w.run([ORDERS]).catch((x: Error) => x)) as Error;
    expect(e.message).toContain("the new code is live and works, but orders.by_ref has no build yet");
    expect(e.message).not.toContain("already marked");
  });

  it("the next deploy deletes the entries that this one could not", async () => {
    const w = await world();
    await w.run([ORDERS]);
    w.live.onLive = async (apply) => (w.buckets.dead.add(4), apply());
    await w.run([]);
    expect(w.said()).toContain("the entries of orders.by_ref were not deleted everywhere");
    w.live.onLive = null;
    w.buckets.dead.clear();
    // Not while two versions share the traffic: the older one may be the one with the index, put back outside this CLI.
    await w.run([], { gradual: 10 });
    expect(w.events).toEqual(["live none + none"]);
    await w.run([]);
    expect(w.events).toEqual(["live none", "remove orders"]);
    await w.run([]);
    expect(w.events).toEqual(["live none"]);
  });
});

describe("what was in service since the last deploy", () => {
  it("a changed secret makes another version, and no new build", async () => {
    const w = await world();
    const { versionId } = await w.run([ORDERS]);
    for (let i = 0; i < 3; i++) w.outside(w.copyOf(versionId!));
    const { build } = (await w.record())!;
    await w.run([ORDERS]);
    expect(w.events).toEqual([`live orders=${build}`]);
  });

  it("ten and more changed secrets need the list's next pages, and no new build", async () => {
    const w = await world();
    const { versionId } = await w.run([ORDERS]);
    for (let i = 0; i < 12; i++) w.outside(w.copyOf(versionId!));
    const { build } = (await w.record())!;
    await w.run([ORDERS]);
    expect(w.events).toEqual([`live orders=${build}`]);
  });

  it("a rollback whose deployment was deleted builds it again, and says why", async () => {
    const w = await world();
    const { versionId } = await w.run([ORDERS]);
    w.outside(w.cf.addVersion(WORKER, []));
    w.cf.deleted.add(`d-${WORKER}-${w.cf.history.get(WORKER)!.length}`);
    w.outside(versionId!);
    const r = await w.run([ORDERS]);
    expect(w.said()).toContain(`orders.by_ref is built: a version without it may have been in service: the version ${versionId} went live a second time, as after a rollback whose own deployment was deleted from Cloudflare's list`);
    expect(r.indexes).toMatchObject({ built: [{ id: A }], outcome: { state: "ready" } });
  });

  it.each([[true, "in service"], [false, "that was in service since its last build"]])("a rollback to a version without the index (still there: %s) builds it again, and says why", async (still, when) => {
    const w = await world();
    const { versionId } = await w.run([ORDERS]);
    const { build } = (await w.record())!;
    const old = w.cf.addVersion(WORKER, []);
    w.outside(old);
    if (!still) w.outside(versionId!);
    const r = await w.run([ORDERS]);
    expect(w.said()).toContain(`orders.by_ref is built: the version ${when} (${old.slice(0, 8)}) has no build of it: a rollback`);
    expect(w.events.slice(0, 3)).toEqual(["withdraw orders", "live none", "announce orders"]);
    expect(r.indexes!.built[0]!.build).toBeGreaterThan(build);
    expect(r.indexes!.outcome).toMatchObject({ state: "ready" });
  });

  it("a rollback to the build before says that its lookups are never complete", async () => {
    const w = await world();
    const first = await w.run([ORDERS]);
    const a = (await w.record())!.build;
    w.outside(w.cf.addVersion(WORKER, []));
    await w.run([ORDERS]);
    w.outside(first.versionId!);
    await w.run([ORDERS]);
    expect(w.said()).toMatch(new RegExp(`names its build ${a}, not \\d+: a rollback.*none of its lookups is complete`));
    expect(deployed(w.events)).toHaveLength(2);
  });

  it("a list that does not go back to the build is no proof, and every deploy moves that point on", async () => {
    const w = await world();
    const { versionId } = await w.run([ORDERS]);
    const { liveSince } = (await w.record())!;
    await w.run([ORDERS]);
    expect((await w.record())!.liveSince).toBe(liveSince);
    w.outside(w.copyOf(versionId!));
    await w.run([ORDERS]);
    expect((await w.record())!.liveSince).not.toBe(liveSince);
    expect(deployed(w.events)).toHaveLength(1);
    w.cf.history.get(WORKER)!.length = 1;
    await w.run([ORDERS]);
    expect(w.said()).toContain("Cloudflare's list of deployments does not go back to its last build");
    expect(deployed(w.events)).toHaveLength(2);
  });

  it("a deployment that Cloudflare lists without a version stops no deploy, and builds again", async () => {
    const w = await world();
    const { versionId } = await w.run([ORDERS]);
    w.cf.deployNow(WORKER, []);
    w.outside(versionId!);
    const r = await w.run([ORDERS]);
    expect(w.said()).toContain("Cloudflare names no version of the deployment");
    expect(r.indexes!.outcome).toMatchObject({ state: "ready" });
  });

  it("the build is recorded with the deployment that put it in service, also when Cloudflare lists that one late", async () => {
    const w = await world();
    const behind = { calls: 0, until: 3 };
    w.live.list = (l) => (deployed(w.events).length === 2 && behind.calls++ < behind.until ? l.slice(1) : l);
    await w.run([ORDERS]);
    expect(behind.calls).toBeGreaterThan(behind.until);
    expect((await w.record())!.liveSince).toBe(`d-${WORKER}-2`);
    await w.run([ORDERS]);
    expect(deployed(w.events)).toHaveLength(1);
  });

  it("one that Cloudflare never lists is not recorded: the walk says so, no lookup is complete, and the next deploy builds again", async () => {
    const w = await world();
    let hidden = true;
    w.live.list = (l) => (hidden && deployed(w.events).length === 2 ? l.slice(1) : l);
    const r = await w.run([ORDERS]);
    const { build } = r.indexes!.built[0]!;
    expect(r.indexes!.outcome).toMatchObject({ state: "restart" });
    expect(await w.record()).toMatchObject({ build, liveSince: null, ready: 0 });
    expect(w.buckets.ready(A, build)).toBe(0);
    hidden = false;
    const again = await w.run([ORDERS]);
    expect(again.indexes!.built[0]!.build).toBeGreaterThan(build);
    expect(again.indexes!.outcome).toMatchObject({ state: "ready" });
  });

  it("a deploy killed before it recorded the build's deployment: the next one builds again, and does not say it was in order", async () => {
    const w = await world();
    await w.run([ORDERS]);
    const { build } = (await w.record())!;
    w.sql("UPDATE gidx_builds SET live_since = NULL");
    const r = await w.run([ORDERS]);
    expect(w.said()).toContain("no version with its last build is known to have gone live");
    expect(r.indexes!.built[0]!.build).toBeGreaterThan(build);
  });

  it("the walk finds such a version, or a later deploy does: both say why, and a deploy builds it again", async () => {
    const w = await world();
    const old = () => w.cf.addVersion(WORKER, []);
    // Back and forth again, while the walk of the deploy asks the shards.
    let gone = "";
    w.live.arm = () => { if (!gone) { const now = w.serving()[0]!; w.outside((gone = old())); w.outside(now); } return {}; };
    const r = await w.run([ORDERS]);
    expect(r.indexes!.outcome).toMatchObject({ state: "restart", why: expect.stringContaining(`the version ${gone.slice(0, 8)} served traffic without orders.by_ref`) });
    expect(w.said()).toContain("Lookups of orders.by_ref are incomplete until the next deploy builds it again");
    expect(w.lines.join("\n")).toContain("ember deploy --env prod builds it again, from the start");
    expect((await w.run([ORDERS])).indexes!.outcome).toMatchObject({ state: "ready" });
    expect(w.said()).toContain(`the version that was in service since its last build (${gone.slice(0, 8)}) has no build of it: a rollback`);
  });

  it("another directory secret builds again", async () => {
    const w = await world();
    await w.run([ORDERS]);
    w.sql("UPDATE gidx_builds SET secret_check = 'another'");
    await w.run([ORDERS]);
    expect(w.said()).toContain("EMBER_DIRECTORY_SECRET changed");
    w.cf.secretsOf(WORKER).delete("EMBER_DIRECTORY_SECRET");
    await w.run([ORDERS]);
    expect(w.said()).toContain("the Worker has no EMBER_DIRECTORY_SECRET");
    expect(w.cf.secretsOf(WORKER).has("EMBER_DIRECTORY_SECRET")).toBe(true);
  });
});

describe("two deploys", () => {
  it("one that is killed in its last step: the next waits for the lock to end, then sees what landed late", async () => {
    const w = await world();
    await w.run([ORDERS]);
    const { build } = (await w.record())!;
    // The call was sent and Cloudflare did not answer. It is applied after the deploy is gone.
    let late: (() => Promise<Response>) | undefined;
    w.live.onLive = async (apply) => { late ??= apply; throw new TypeError("fetch failed"); };
    await expect(w.run([])).rejects.toThrow("fetch failed");
    w.live.onLive = null;
    const e = (await w.run([ORDERS]).catch((x: Error) => x)) as Error;
    expect(e.message).toMatch(/deploy:[0-9a-f-]+ holds the deploy lock since .* until/);
    expect(deployed(w.events)).toEqual([]);

    await late!();
    w.clock.now += LEASE_MS;
    const r = await w.run([ORDERS]);
    expect(w.said()).toContain("had ended without a release");
    expect(r.indexes!.built[0]!.build).toBeGreaterThan(build);
    expect(r.indexes!.outcome).toMatchObject({ state: "ready" });
  });

  it("does not go live once its lock is over: telling the buckets took too long", async () => {
    const w = await world();
    await w.run([ORDERS]);
    const [before, tell] = [w.serving(), w.buckets.before!];
    w.buckets.before = (b) => { tell(b); if (b.ops[0]?.op === "withdraw") w.clock.now += LEASE_MS; };
    await expect(w.run([])).rejects.toThrow("no longer holds the deploy lock");
    expect(w.serving()).toEqual(before);
  });

  it("a refused call has not landed: the lock is free at once", async () => {
    const w = await world();
    await w.run([ORDERS]);
    w.cf.failDeployments = 1;
    await expect(w.run([ORDERS])).rejects.toThrow("deployment failed");
    await w.run([ORDERS]);
    expect(deployed(w.events)).toHaveLength(1);
  });

  it("stops when another one changed the index, or went live, since this one began", async () => {
    const w = await world();
    const { versionId } = await w.run([ORDERS]);
    for (const change of [() => void w.sql("UPDATE gidx_builds SET removed = build + 1"), () => w.outside(w.copyOf(versionId!))]) {
      // Between the plan and the lock: when the version is uploaded.
      let done = false;
      const calls = w.cf.calls;
      const push = calls.push.bind(calls);
      calls.push = (...c) => { if (!done && c[0]!.method === "POST" && c[0]!.path.endsWith("/versions")) (done = true), change(); return push(...c); };
      const before = w.serving();
      await expect(w.run([ORDERS])).rejects.toThrow("another deploy went live, or changed a global index, since this one began; nothing went live");
      calls.push = push;
      if (w.serving()[0] === before[0]) await w.run([ORDERS]);
    }
  });

  it("the second version is not deployed over another deploy's", async () => {
    const w = await world();
    w.buckets.before = () => { if (w.serving().length && !w.buckets.calls.some((c) => c.ops.length)) w.outside(w.cf.addVersion(WORKER, [{ type: "plain_text", name: "EMBER_GIDX", text: `{"${A}":5}` }])); };
    await expect(w.run([ORDERS])).rejects.toThrow("its code must not replace that one's");
    expect(w.serving().map(w.buildsOf)).toEqual([{ [A]: 5 }]);
  });

  it.each(["before the first version was recorded", "while the first version was waited for", "while the second version was uploaded"])("nor over one with the very same builds: %s", async (when) => {
    const w = await world();
    let other: string | undefined;
    const go = () => { if (!other && w.serving().length) w.outside((other = w.copyOf(w.serving()[0]!))); };
    if (when.startsWith("before")) w.live.onLive = async (apply) => { const r = await apply(); go(); return r; };
    if (when.includes("waited")) w.buckets.before = go;
    const push = w.cf.calls.push.bind(w.cf.calls);
    if (when.includes("uploaded")) w.cf.calls.push = (...c) => (c[0]!.path.endsWith("/versions") && c[0]!.method === "POST" && go(), push(...c));
    const e = (await w.run([ORDERS]).catch((x: Error) => x)) as Error;
    expect(e.message).toMatch(/this deploy stopped before its second version: another deployment was made since .* orders\.by_ref has no build of this deploy\. Look at what is in service/);
    expect(e.message).not.toContain("the new code is live and works");
    expect(w.serving()).toEqual([other]);
    // No number is announced for a version that will not come.
    if (!when.includes("uploaded")) expect(w.buckets.calls.flatMap((c) => c.ops)).toEqual([]);
    expect(w.sql("SELECT deploy_op FROM environments")).toEqual([{ deploy_op: null }]);
    w.live.onLive = null;
    expect((await w.run([ORDERS])).indexes).toMatchObject({ outcome: { state: "ready" } });
  });

  it("the second version sends no secret: one that was changed since the first stays", async () => {
    const w = await world();
    const secrets = () => w.cf.secretsOf(WORKER);
    const tell = w.buckets.before!;
    w.buckets.before = (b) => { tell(b); if (secrets().size) secrets().set("EMBER_DIR_GEN", "newer"), secrets().set("EMBER_DIR_LAYOUT", "newer"); };
    await w.run([ORDERS]);
    expect([secrets().get("EMBER_DIR_GEN"), secrets().get("EMBER_DIR_LAYOUT")]).toEqual(["newer", "newer"]);
    const uploads = w.cf.calls.filter((c) => c.metadata);
    expect(uploads.map((c) => c.metadata.bindings.some((b: { type: string }) => b.type === "secret_text"))).toEqual([true, false]);
    expect(uploads[1]!.metadata.keep_bindings).toContain("secret_text");
  });

  it("the second version has the CPU limit and the placement of the first", async () => {
    const w = await world({ limits: { cpuMs: 50 }, placement: "smart" });
    await w.run([ORDERS]);
    const made = w.cf.history.get(WORKER)!.map((d) => w.cf.versionFields.get(d.versions[0]!.version_id));
    expect(made).toHaveLength(2);
    for (const v of made) expect(v).toMatchObject({ limits: { cpu_ms: 50 }, placement: { mode: "smart" } });
  });

  it("a secret that the deploy itself writes after its first version is no other deploy", async () => {
    const w = await world();
    w.live.jwks = true;
    w.live.due = ["tasks.by_at#aaaaaaaa"];
    const r = await w.run([ORDERS]);
    expect(w.cf.secretsOf(WORKER).has("EMBER_AUTH_JWKS")).toBe(true);
    expect(w.cf.history.get(WORKER)).toHaveLength(3);
    expect(r).toMatchObject({ indexes: { outcome: { state: "ready" } }, dueArm: { fresh: true } });
    expect(w.lines.join("\n")).not.toContain("armed again");
    expect((await w.run([ORDERS])).dueArm).toBeUndefined();
  });

  it("a version that another deploy uploaded meanwhile: the second one does not take its secrets", async () => {
    const w = await world();
    const tell = w.buckets.before!;
    // A deploy with other secrets that waits for the lock, and says that nothing went live.
    let theirs: string | undefined;
    w.buckets.before = (b) => { tell(b); if (b.ops[0]?.op === "announce") theirs ??= (w.cf.secretsOf(WORKER).set("EMBER_ADMIN_TOKEN", "theirs"), w.copyOf(w.serving()[0]!)); };
    const e = (await w.run([ORDERS]).catch((x: Error) => x)) as Error;
    expect(e.message).toContain(`this deploy stopped before its second version: the version ${theirs} was uploaded since its first one, and the second one would take its secrets from that. orders.by_ref has no build of this deploy`);
    expect(deployed(w.events)).toEqual(["live none"]);
    expect(w.serving()).not.toContain(theirs);
    w.buckets.before = tell;
    expect((await w.run([ORDERS])).indexes?.outcome).toMatchObject({ state: "ready" });
  });

  it("names the deployment that its second version went over", async () => {
    const w = await world();
    let theirs = "", calls = 0;
    w.live.onLive = (apply) => (++calls === 2 && w.outside((theirs = w.cf.addVersion(WORKER, []))), apply());
    await w.run([ORDERS]);
    expect(w.lines.join("\n")).toContain(`(version ${theirs}) went live right before the second version of this deploy, which replaced its code`);
    w.live.onLive = null;
    await w.run([ORDERS, USERS]);
    expect(w.lines.join("\n")).not.toContain("replaced its code");
  });

  it("a list that has the first version late delays the second, and does not stop it", async () => {
    const w = await world();
    await w.run([ORDERS]);
    // Built again, while the version that a late list shows names the build before.
    w.live.check = "other";
    const [known, shown] = [w.cf.history.get(WORKER)!.length, new Map<string, number>()];
    w.live.list = (all) => all.filter((d, i) => { const { id } = d as { id: string }; return all.length - i <= known || shown.set(id, (shown.get(id) ?? 0) + 1).get(id)! > 2; });
    expect((await w.run([ORDERS])).indexes).toMatchObject({ built: [{ id: A }], outcome: { state: "ready" } });
  });

  it("P1b: another version right before the second one: every shard is armed again for the .due() indexes", async () => {
    const w = await world();
    w.live.due = ["tasks.by_at#aaaaaaaa"];
    await w.run([]);
    const [old] = w.serving() as [string];
    expect((await w.run([])).dueArm).toBeUndefined();
    let calls = 0;
    // Under the lock, and sent already: only what Cloudflare lists afterwards can show it.
    w.live.onLive = (apply) => (++calls === 2 && w.outside(old), apply());
    const r = await w.run([ORDERS]);
    expect(r).toMatchObject({ dueArm: { report: { shards: 1 } }, indexes: { outcome: { state: "ready" } } });
    expect(w.live.armed).toContain("global:main");
    w.live.onLive = null;
    expect((await w.run([ORDERS])).dueArm).toBeUndefined();
    // And none when nothing came between the two.
    const plain = await w.run([ORDERS, USERS]);
    expect([plain.dueArm, w.live.armed]).toEqual([undefined, []]);
    // Nor is a Worker new that something else was put in service on meanwhile.
    const other = await world();
    other.live.due = w.live.due;
    other.live.onLive = (apply) => (other.outside(other.cf.addVersion(WORKER, [])), apply());
    expect((await other.run([])).dueArm).toMatchObject({ report: { shards: 1 } });
  });

  it("a rollback right after the second version, undone before the deployment is recorded, spends the build", async () => {
    const w = await world();
    await w.run([]);
    const [old] = w.serving() as [string];
    let calls = 0;
    w.live.onLive = async (apply) => {
      const r = await apply();
      if (++calls === 2) { const [now] = w.serving() as [string]; w.outside(old), w.outside(now); }
      return r;
    };
    expect((await w.run([ORDERS])).indexes!.outcome).toMatchObject({ state: "restart" });
    expect(w.buckets.ready(A, (await w.record())!.build)).toBe(0);
  });
});

describe("what is refused", () => {
  it("--gradual while an index is added, removed or built; not otherwise", async () => {
    const w = await world();
    await w.run([ORDERS]);
    await expect(w.run([ORDERS, USERS], { gradual: 10 })).rejects.toThrow("Run it without --gradual");
    await expect(w.run([], { gradual: 10 })).rejects.toThrow("this deploy removes orders.by_ref");
    expect(w.events).toEqual([]);
    await w.run([ORDERS], { gradual: 10 });
    const { build } = (await w.record())!;
    expect(w.events).toEqual([`live orders=${build} + orders=${build}`]);
  });

  it("no admin token, no registry, no buckets: before anything is uploaded", async () => {
    const w = await world();
    await expect(w.run([ORDERS], { registry: false })).rejects.toThrow("need the account registry");
    const saved = process.env.EMBER_ADMIN_TOKEN;
    delete process.env.EMBER_ADMIN_TOKEN;
    try {
      await expect(w.run([ORDERS], { adminToken: undefined as never })).rejects.toThrow("needs EMBER_ADMIN_TOKEN");
    } finally {
      if (saved !== undefined) process.env.EMBER_ADMIN_TOKEN = saved;
    }
    expect(w.serving()).toEqual([]);
    await w.run([]);
    w.sql("UPDATE environments SET dir_layout = NULL, dir_buckets = NULL, dir_incarnation = NULL");
    const before = w.serving();
    await expect(w.run([ORDERS])).rejects.toThrow("ember shards directory migrate --env prod");
    expect(w.serving()).toEqual(before);
  });
});

describe("a build that does not end", () => {
  it("does not fail the deploy, says which shard, and the next deploy goes on with the same build", async () => {
    const w = await world();
    w.live.arm = () => ({ refused: { code: "MigrationRefused", message: "no" } });
    const r = await w.run([ORDERS]);
    expect(r.indexes!.outcome).toMatchObject({ state: "incomplete" });
    expect(w.said()).toContain("orders.by_ref is not complete yet");
    expect(w.lines.join("\n")).toContain("global:main: MigrationRefused");
    const { build } = (await w.record())!;
    w.live.arm = () => ({});
    await w.run([ORDERS]);
    expect(w.events).toEqual([`live orders=${build}`, "announce orders", "ready orders"]);
  });

  it("a bucket that lost its data makes the next deploy build again", async () => {
    const w = await world();
    w.live.arm = () => (w.buckets.lose(3), {});
    await w.run([ORDERS]);
    expect(w.lines.join("\n")).toContain("ember deploy --env prod builds it again, from the start");
    const { build } = (await w.record())!;
    w.live.arm = () => ({});
    const r = await w.run([ORDERS]);
    expect(r.indexes!.built[0]!.build).toBeGreaterThan(build);
    expect(r.indexes!.outcome).toMatchObject({ state: "ready" });
  });

  it("another directory secret begins one new build, not one per deploy while it does not end", async () => {
    const w = await world();
    await w.run([ORDERS]);
    w.live.check = "other";
    w.live.arm = () => ({ refused: { code: "MigrationRefused", message: "no" } });
    const { build } = (await w.run([ORDERS])).indexes!.built[0]!;
    expect((await w.run([ORDERS])).indexes).toMatchObject({ kept: [{ id: A, build }], built: [], outcome: { state: "incomplete" } });
    w.live.arm = () => ({});
    expect((await w.run([ORDERS])).indexes).toMatchObject({ kept: [{ id: A, build }], outcome: { state: "ready" } });
  });

  it("a later deploy that can ask no shard says so, and that the index is not complete", async () => {
    const w = await world();
    w.live.arm = () => ({ refused: { code: "MigrationRefused", message: "no" } });
    await w.run([ORDERS]);
    const saved = process.env.EMBER_ADMIN_TOKEN;
    delete process.env.EMBER_ADMIN_TOKEN;
    try {
      const r = await w.run([ORDERS], { adminToken: undefined as never });
      expect(r.indexes!.outcome).toMatchObject({ state: "incomplete", why: expect.stringContaining("no EMBER_ADMIN_TOKEN") });
      expect(w.said()).toMatch(/warning: global indexes: orders\.by_ref is not complete yet: this deploy had no EMBER_ADMIN_TOKEN.*complete: false/);
    } finally {
      if (saved !== undefined) process.env.EMBER_ADMIN_TOKEN = saved;
    }
  });

  it("one call that global:main does not answer is not a build that stopped", async () => {
    const w = await world();
    await w.run([ORDERS]);
    w.live.arm = () => Response.json({ ok: false, error: { code: "Unavailable", message: "busy" } }, { status: 503 });
    await w.run([ORDERS]);
    expect(w.said()).toMatch(/global:main did not say whether it can send to the index buckets \(.*busy.*\)\. The builds are done/);
    expect(w.said()).not.toContain("stopped");
  });

  it("a --wait that ends before the second version says that there is no build; after it, the shards are asked all the same", async () => {
    const wait = { wait: { timeoutMs: 1_000, intervalMs: 100 } };
    const w = await world();
    w.live.ready = () => false;
    await expect(w.run([ORDERS], wait)).rejects.toThrow();
    expect(w.said()).toContain("this deploy ended before its second version, so orders.by_ref has no build yet");
    w.live.ready = () => deployed(w.events).length < 2 && !w.buildsOf(w.serving()[0]!)[A];
    await expect(w.run([ORDERS], wait)).rejects.toThrow();
    expect(w.said()).toContain("orders.by_ref: complete");
    const refused = await world();
    refused.buckets.before = (b) => { if (b.ops.length) refused.live.migrated = false; };
    await expect(refused.run([ORDERS], wait)).rejects.toThrow("Schema migration refused");
    expect(refused.said()).toContain("orders.by_ref is not complete yet: shards refuse this deploy's migration");
  });

  it("global:main without the layout secret is named, also when there is nothing to build", async () => {
    const w = await world();
    await w.run([ORDERS]);
    w.live.arm = () => ({ blocked: "layout_secret" });
    await w.run([ORDERS]);
    expect(w.said()).toContain("global:main runs without EMBER_DIR_LAYOUT");
    expect(w.said()).toContain("ember shards directory status --env prod");
  });
});

it("a lock of another command keeps a deploy from going live", async () => {
  const w = await world();
  await w.run([ORDERS]);
  const l = await DeployLease.acquire(w.exec, "chat", "prod", "index-ready");
  await expect(w.run([ORDERS])).rejects.toThrow("index-ready");
  expect(w.events).toEqual([]);
  await l.release();
});

it("an index that is built again and removed is named once when nobody can tell the buckets", async () => {
  const w = await world();
  await w.run([ORDERS]);
  vi.stubEnv("EMBER_ADMIN_TOKEN", undefined);
  try {
    await expect(w.run([ORDERS], { adminToken: undefined as never, rebuildIndexes: [ORDERS] })).rejects.toThrow("about orders.by_ref, and for that it needs EMBER_ADMIN_TOKEN");
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("the last lines of a build", () => {
  const builds = [{ id: A, name: "orders.by_ref", build: 7 }];
  const say = (r: Parameters<typeof outcomeLines>[1]) => outcomeLines(builds, r, "prod").join("\n");
  it("say what lookups answer meanwhile and what goes on with it", () => {
    const until = "Until then a lookup that finds nobody says complete: false";
    expect(say({ state: "ready", shards: 1 })).toBe("  global indexes: orders.by_ref: complete (1 shard asked)");
    expect(say({ state: "incomplete", why: "W", shards: 2 })).toBe(`  warning: global indexes: orders.by_ref is not complete yet: W. ${until}\n    ember index ready --env prod goes on where this stopped, and so does the next deploy`);
    expect(say({ state: "restart", why: "W", spent: [] })).toBe(`  warning: global indexes: orders.by_ref is not complete yet: W. ${until}\n    ember deploy --env prod builds it again, from the start`);
    expect(say({ state: "overtaken", why: "W" })).toBe(`  warning: global indexes: orders.by_ref is not complete yet: W. ${until}\n    the later deploy goes on with it`);
    const two = [...builds, { id: B, name: "users.by_email", build: 7 }];
    expect(outcomeLines(two, { state: "overtaken", why: "W", complete: ["users.by_email"] }, "prod")).toEqual(["  global indexes: users.by_email: complete, by a later deploy (W)", ...say({ state: "overtaken", why: "W" }).split("\n")]);
    expect(outcomeLines(two, { state: "incomplete", why: "W", shards: 1, complete: ["users.by_email"] }, "prod")).toEqual(["  global indexes: users.by_email: complete, by another run", ...say({ state: "incomplete", why: "W", shards: 1 }).split("\n")]);
    const done = { indexes: { kept: [], built: [], removed: [], outcome: { state: "overtaken", why: "W", complete: [ORDERS] } } } as never;
    expect([deployExitCode(done, [ORDERS]), deployExitCode(done, [ORDERS, USERS])]).toEqual([0, 1]);
    for (const state of ["restart", "overtaken"] as const)
      expect(say({ state, why: "W", lookups: "L", ...(state === "restart" ? { spent: [] } : {}) } as never)).toBe("  warning: global indexes: orders.by_ref is not complete yet: W. L\n    ember deploy --env prod builds it again, from the start");
  });
});
