// `ember deploy` and global indexes (#248 slice 2c2, docs/design/routing.md §3.7): two versions for a new build, `ready` taken
// back before a version without the index, and what a rollback or a killed deploy leaves. Against the fake Cloudflare
// account; its Worker answers with the engine's own index buckets, as the version that Cloudflare says is live.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineSchema, defineTable, globalIndexesOf, v } from "@freecorps/ember-server";
import { afterAll, describe, expect, it } from "vitest";
import { projectFrom, validateConfig } from "../src/config.ts";
import { DeployLease, LEASE_MS } from "../src/deploy-lease.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { outcomeLines } from "../src/deploy/global-indexes.ts";
import { readBuilds } from "../src/global-indexes.ts";
import { fakeAccount } from "./fake-account.ts";
import { fakeIndexBuckets } from "./fake-index-buckets.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `deploy-gidx-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const WORKER = "ember-chat-prod";
const N = 32;
const CODE = "export default { fetch() { return new Response('ok') } }";
const ORDERS = "orders.by_ref", USERS = "users.by_email";
const table = (field: string, global: boolean) => defineTable({ [field]: v.string() }).index(`by_${field}`, [field], global ? { global: true } : {});
const schemaOf = (...names: string[]) => defineSchema({ tables: { orders: table("ref", names.includes(ORDERS)), users: table("email", names.includes(USERS)) } as never }).manifest;
const ids = Object.fromEntries(globalIndexesOf(schemaOf(ORDERS, USERS)).map((i) => [i.name, i.id]));
const A = ids[ORDERS]!, B = ids[USERS]!;

let n = 0;
async function world() {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} } });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config));
  const clock = { now: Date.UTC(2026, 11, 1) };
  const cf = fakeAccount({ namespaces: true, versions: true, d1Now: () => clock.now });
  const buckets = fakeIndexBuckets(N);
  /** What happens, in order: versions put in service and operations in the buckets. */
  const events: string[] = [];
  const live = {
    indexes: [] as Array<{ id: string; name: string }>, arm: (): object => ({}), migrated: true,
    /** Instead of Cloudflare's answer to a call that puts a version in service. */
    onLive: null as null | ((apply: () => Promise<Response>) => Promise<Response>),
    /** What Cloudflare lists instead of its deployments, the newest first. */
    list: null as null | ((all: unknown[]) => unknown[]),
  };
  const buildsOf = (id: string): Record<string, number> => JSON.parse((cf.versionsOf.get(WORKER)?.get(id) as Array<{ name: string; text?: string }> | undefined)?.find((b) => b.name === "EMBER_GIDX")?.text ?? "{}");
  const serving = () => (cf.history.get(WORKER)?.[0]?.versions ?? []).map((x) => x.version_id);
  const named = (o: Record<string, number>) => Object.entries(o).map(([id, build]) => `${id === A ? "orders" : "users"}=${build}`).join(" ") || "none";
  let shown: string | undefined;
  buckets.before = (b) => { for (const o of b.ops) if (b.from === 0) events.push(`${o.op} ${o.index === A ? "orders" : "users"}`); };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === "https://api.cloudflare.com") {
      const goes = init?.method === "PUT" && url.pathname.endsWith(`/scripts/${WORKER}`) || init?.method === "POST" && url.pathname.endsWith("/deployments");
      const apply = () => cf.fetchImpl(input, init);
      const r = goes && live.onLive ? await live.onLive(apply) : await apply();
      if (live.list && r.ok && (init?.method ?? "GET") === "GET" && url.pathname.endsWith("/deployments")) {
        const x = (await r.json()) as { result: { deployments: unknown[] } };
        return Response.json({ ...x, result: { deployments: live.list(x.result.deployments) } });
      }
      const now = cf.history.get(WORKER)?.[0];
      if (goes && now && serving().join() !== shown) events.push(`live ${serving().map((id) => named(buildsOf(id))).join(" + ")}`), (shown = serving().join());
      return r;
    }
    if (!serving().length) return Response.json({}, { status: 404 });
    const path = url.pathname.slice("/api/_ember/".length);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === "directory/buckets") return buckets.answer(body, { indexes: live.indexes, check: "check" });
    if (path === "directory/arm") {
      const builds = buildsOf(serving()[0]!);
      return Response.json({ ok: true, shard: body.shard, refused: null, done: Object.fromEntries(live.indexes.map((i) => [i.id, builds[i.id] ?? 0])), ...live.arm() });
    }
    if (path === "status") {
      const no = live.migrated ? null : { at: 0, fromVersion: null, toVersion: "f".repeat(64), code: "MigrationRefused", message: "no" };
      return Response.json({ ok: true, expectedVersion: "f".repeat(64), shards: [{ shard: "global:main", expectedVersion: "f".repeat(64), schemaVersion: "f".repeat(64), ready: !no, staged: [], migrationError: no, lastMigrationError: no, version: 1, databaseSize: 0 }] });
    }
    const pinned = /="(.+)"/.exec(new Headers(init?.headers).get("cloudflare-workers-version-overrides") ?? "")?.[1];
    if (pinned) return Response.json({ ok: true, features: [], version: pinned, directory: { layout: "buckets", n: N, protocol: 1 } });
    return Response.json({ ok: true, features: [], directory: { protocol: 1 } }, { status: path === "capabilities" ? 200 : 404 });
  }) as typeof fetch;
  const sql = (q: string, ...p: Array<string | number | null>) => [...cf.dbs.values()][0]!.db.prepare(q).all(...p) as Array<Record<string, unknown>>;
  const exec = async (q: string, ...p: unknown[]) => sql(q, ...(p as string[]));
  const lines: string[] = [];
  const run = async (names: string[], o: Partial<DeployOptions> = {}) => {
    const schema = schemaOf(...names);
    events.length = lines.length = buckets.calls.length = 0;
    live.indexes = globalIndexesOf(schema).map(({ id, name }) => ({ id, name }));
    clock.now += 1_000;
    return deploy(projectFrom(dir, config), {
      env: "prod", token: "t", accountId: "acc", fetch: fetchImpl, sleep: async (ms) => void (clock.now += ms), adminToken: "admin", log: (l) => lines.push(l),
      prebuilt: { build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null, directoryProtocol: 1, globalIndexes: 1 }, hasCrons: false, schemaVersion: "f".repeat(64), schema: schema as never },
      ...o,
    });
  };
  const record = async (id = A) => (await readBuilds(exec, "chat", "prod")).get(id);
  /** Puts a version in service from outside this CLI. */
  const outside = (id: string) => cf.deployNow(WORKER, [{ version_id: id, percentage: 100 }]);
  const copyOf = (id: string) => cf.addVersion(WORKER, cf.versionsOf.get(WORKER)!.get(id) as unknown[]);
  const said = () => lines.filter((l) => /global indexes/.test(l)).join("\n");
  return { cf, clock, buckets, events, live, lines, said, run, record, exec, sql, outside, copyOf, serving, buildsOf };
}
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
    await expect(w.run([ORDERS])).rejects.toThrow("another deploy went live since");
    expect(w.serving().map(w.buildsOf)).toEqual([{ [A]: 5 }]);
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

describe("the last lines of a build", () => {
  const builds = [{ id: A, name: "orders.by_ref", build: 7 }];
  const say = (r: Parameters<typeof outcomeLines>[1]) => outcomeLines(builds, r, "prod").join("\n");
  it("say what lookups answer meanwhile and what goes on with it", () => {
    const until = "Until then a lookup that finds nobody says complete: false";
    expect(say({ state: "ready", shards: 1 })).toBe("  global indexes: orders.by_ref: complete (1 shard asked)");
    expect(say({ state: "incomplete", why: "W", shards: 2 })).toBe(`  warning: global indexes: orders.by_ref is not complete yet: W. ${until}\n    ember deploy --env prod goes on where this stopped`);
    expect(say({ state: "restart", why: "W", spent: [] })).toBe(`  warning: global indexes: orders.by_ref is not complete yet: W. ${until}\n    ember deploy --env prod builds it again, from the start`);
    expect(say({ state: "overtaken", why: "W" })).toBe(`  warning: global indexes: orders.by_ref is not complete yet: W. ${until}\n    the later deploy goes on with it`);
    for (const state of ["restart", "overtaken"] as const)
      expect(say({ state, why: "W", lookups: "L", ...(state === "restart" ? { spent: [] } : {}) } as never)).toBe("  warning: global indexes: orders.by_ref is not complete yet: W. L\n    ember deploy --env prod builds it again, from the start");
  });
});
