// The generation bump on the CLI side (#218 slice 6a′, docs/design/catalog.md §4.3, §4.4, §6.2): `ember shards
// directory reregister [--bucket b]… --yes` against a node:sqlite registry, the fake account's versions and
// deployments, and an in-memory runtime answering `/shards/migration`, `/shards/losses` and `/shards/buckets` as the
// runtime does: its refusals, the allocation (EMBER_DIR_GEN's map, each scope bucket's W, coalescing past 1 KiB), the
// lock (the plain compare-and-set, a crashed run's lock taken over), a crash at every step and the resume that finishes
// the same bump (without a second deploy when the first is proven live, #368), and `ack-loss` reading real shed records through `GET /shards/buckets?t0=`.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ackLossCommand, registryLosses, RETRY_MAX_MS, syncRootLosses, type AckLossDeps } from "../src/directory-losses.ts";
import { D1_NOW_MS, DIRECTORY_TABLES_DDL, DirectoryLock, migrateDirectoryRegistry, type RegistryBatch, type RegistryExec } from "../src/directory-registry.ts";
import { bumpProgress, GEN_MAP_MAX, nextGenMap, readBuckets, reregisterCommand, shedRecords, type BucketStatus, type ReregisterDeps } from "../src/directory-reregister.ts";
import { openDirectoryDeploy, type VersionDirectory } from "../src/deploy/directory.ts";
import { REGISTRY_DDL } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";

const P = "chat";
const E = "prod";
const INC = "i0123456789abcdef0123";
const WORKER = "ember-chat-prod";
const N = 4;
const H = 3_600_000;
const T0 = 1_800_000_000_000;
const HASH = "sha256-bundle";

function registry() {
  const db = new DatabaseSync(":memory:");
  const clock = { ms: T0 };
  /** Throws once on the first statement matching (before it runs: the statement never committed). */
  const crash = { on: null as RegExp | null };
  const exec: RegistryExec = async (sql, ...params) => {
    if (crash.on?.test(sql)) {
      crash.on = null;
      throw new Error("crash: the registry call failed");
    }
    const q = sql.replaceAll(D1_NOW_MS, String(clock.ms));
    const stmt = db.prepare(q);
    return /RETURNING|^\s*SELECT/i.test(q) ? (stmt.all(...(params as Array<string | number | null>)) as Array<Record<string, unknown>>) : (stmt.run(...(params as Array<string | number | null>)), []);
  };
  /** One D1 batch: a transaction, rolled back whole when any statement fails (a crash on any of them included). */
  const batch: RegistryBatch = async (stmts) => {
    db.exec("BEGIN");
    try {
      const out: Array<Array<Record<string, unknown>>> = [];
      for (const s of stmts) out.push(await exec(s.sql, ...s.params));
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  for (const q of [...REGISTRY_DDL, ...DIRECTORY_TABLES_DDL]) db.exec(q);
  return { db, clock, crash, exec, batch };
}

type Loss = { loss: number; cause: string; kind: string; scope: string; gen: number | null; at: number; deployedAt: number | null; ackFast: boolean; rebuilt?: boolean };

/** The runtime as the CLI sees it: the root's losses (merged by cause, `deployedAt` completed), and its buckets' status. */
function runtime() {
  const s = {
    losses: null as { since: number; acked: number; rows: Loss[] } | null,
    buckets: new Map<number, BucketStatus>(Array.from({ length: N }, (_, b) => [b, { b, rows: 0, atGen: { gen: 0, rows: 0 }, legacy: 0, bytes: 4096, shed: [] }])),
    /** Every `/shards/buckets` query string, in order. */
    reads: [] as string[],
    records: [] as Array<{ cause: string; deployedAt?: number | null }>,
    /** The next POST of a record fails (nothing taken). */
    down: false,
    /** Buckets that answer an error in their slot. */
    broken: new Set<number>(),
    /** Not served (a runtime before level 30). */
    noBuckets: false,
    /** `/shards/migration` answers 503 this many times (the root briefly unreadable). */
    rootDown: 0,
    /** The runtime's own page cap (64 today): a smaller one answers shorter pages than asked. */
    cap: 64,
    /** The next record POST carrying a deployment time fails (nothing taken). */
    failDeployedAt: false,
  };
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/_ember/shards/migration" && s.rootDown > 0) {
      s.rootDown--;
      return json({ ok: false, error: { code: "directory_unavailable", message: "the root could not be read" } }, 503);
    }
    if (url.pathname === "/api/_ember/shards/migration") {
      return json({ ok: true, layout: "buckets", n: N, incarnation: INC, root: "decided", dirDoId: "root-1", maxRowid: 0, state: "open", losses: s.losses });
    }
    if (url.pathname === "/api/_ember/shards/buckets" && !s.noBuckets) {
      s.reads.push(url.search);
      const from = Number(url.searchParams.get("from"));
      const end = Math.min(N, from + Math.min(s.cap, Number(url.searchParams.get("limit"))));
      const out = [];
      for (let b = from; b < end; b++) out.push(s.broken.has(b) ? { b, error: "DirectoryMismatch (layout) gone" } : s.buckets.get(b)!);
      return json({ ok: true, n: N, buckets: out, next: end < N ? end : null });
    }
    if (url.pathname !== "/api/_ember/shards/losses" || init?.method !== "POST") return json({ ok: false, error: { code: "not_found", message: "no" } }, 404);
    if (s.down) {
      s.down = false;
      return json({ ok: false, error: { code: "directory_unavailable", message: "down" } }, 503);
    }
    const body = JSON.parse(String(init.body)) as { record?: Loss; ack?: { loss: number } };
    if (s.failDeployedAt && typeof body.record?.deployedAt === "number") {
      s.failDeployedAt = false;
      return json({ ok: false, error: { code: "directory_unavailable", message: "down" } }, 503);
    }
    const l = (s.losses ??= { since: 0, acked: 0, rows: [] });
    if (body.record) {
      const r = body.record;
      s.records.push({ cause: r.cause, deployedAt: r.deployedAt ?? null });
      const old = l.rows.find((x) => x.cause === r.cause);
      // A `bump:` record starts the root's occupancy rebuild (§4.5): `rebuilt` false until `rebuild()` (its alarm) runs.
      if (!old) l.rows.push({ ...r, deployedAt: r.deployedAt ?? null, ackFast: false, ...(r.cause.startsWith("bump:") ? { rebuilt: false } : {}) });
      else if (old.deployedAt === null && typeof r.deployedAt === "number") old.deployedAt = r.deployedAt;
      l.since = Math.max(l.since, r.loss);
    } else if (body.ack) {
      l.acked = Math.max(l.acked, body.ack.loss);
    }
    return json({ ok: true, since: l.since, acked: l.acked });
  }) as typeof fetch;
  /** The root's alarm finishing every owed rebuild. */
  const rebuild = () => {
    for (const r of s.losses?.rows ?? []) if (r.rebuilt === false) r.rebuilt = true;
  };
  return { s, rebuild, admin: { url: "https://ember-chat-prod.acme.workers.dev", adminToken: "t", fetch: fetchImpl } };
}

/** A bucketed environment (migrated at T0), version `v1` deployed by this CLI (its bundle hash recorded). */
async function setup(o: { layout?: "global" | "buckets" } = {}) {
  const reg = registry();
  await migrateDirectoryRegistry(reg.exec, { tables: false });
  await reg.exec("INSERT INTO environments (project, env, worker, created_at, updated_at) VALUES (?, ?, ?, 0, 0)", P, E, WORKER);
  if ((o.layout ?? "buckets") === "buckets") {
    await reg.exec("UPDATE environments SET dir_layout = 'buckets', dir_buckets = ?, dir_incarnation = ?, dir_migrate = ? WHERE project = ? AND env = ?", N, INC, JSON.stringify({ n: N, incarnation: INC, step: "done", openedAt: T0 }), P, E);
  }
  const cf = fakeAccount({ versions: true, d1Now: () => reg.clock.ms });
  cf.clock.now = () => reg.clock.ms;
  cf.workers.add(WORKER);
  cf.addVersion(WORKER, []); // v0
  const v1 = cf.addVersion(WORKER, []);
  cf.deployNow(WORKER, [{ version_id: v1, percentage: 100 }]);
  /** What a deploy of this CLI records: its deployments row (with the bundle hash) and the bucketed layout's dir_deployments row. */
  const recordDeploy = async (v: string) => {
    await reg.exec("INSERT INTO deployments (project, env, worker, version_id, at, bundle_hash) VALUES (?, ?, ?, ?, ?, ?)", P, E, WORKER, v, reg.clock.ms, HASH);
    await reg.exec("INSERT INTO dir_deployments (project, env, incarnation, version_id, at) VALUES (?, ?, ?, ?, ?)", P, E, INC, v, reg.clock.ms);
  };
  await recordDeploy(v1);
  const rt = runtime();
  const log: string[] = [];
  const deploys: Array<{ holder: string; bundleHash: string; gen: number; map: string | null }> = [];
  /** The deploy fails once before uploading (the K16 redeploy crashed), or after uploading a version it never deployed. */
  const deployFails = { next: false, afterUpload: false };
  /** The directory each version reports: v1's has no generation, a bump's deploy carries the registry's map. */
  const reports = new Map<string, VersionDirectory | { error: string }>([[v1, { layout: "buckets", n: N, protocol: 1, gen: 0, gens: { all: 0, b: {} }, born: false, instance: null }]]);
  const deps: ReregisterDeps = {
    exec: reg.exec,
    batch: reg.batch,
    project: P,
    env: E,
    admin: rt.admin,
    readVersion: async (v) => reports.get(v) ?? { error: `no version ${v}` },
    versions: async () => {
      const head = cf.history.get(WORKER)?.[0]?.versions ?? [];
      const latest = [...(cf.versionsOf.get(WORKER)?.keys() ?? [])].at(-1) ?? null;
      return { deployed: head.length === 1 && head[0]!.percentage === 100 ? head[0]!.version_id : null, latest };
    },
    deployBump: async ({ holder, bundleHash }) => {
      const [row] = await reg.exec("SELECT dir_gen, dir_gen_map, dir_op FROM environments");
      // `ember deploy` under the lock: refused unless its holder holds it (as `deploy`'s directory option does).
      if (row!.dir_op !== holder) throw new Error("deploy: the directory lock is not held by this run");
      deploys.push({ holder, bundleHash, gen: Number(row!.dir_gen), map: row!.dir_gen_map as string | null });
      if (deployFails.next) {
        deployFails.next = false;
        throw new Error("deploy: the upload failed");
      }
      if (deployFails.afterUpload) {
        deployFails.afterUpload = false;
        reg.clock.ms += 10_000;
        const up = cf.addVersion(WORKER, []);
        await reg.exec("INSERT INTO deployments (project, env, worker, version_id, at, bundle_hash) VALUES (?, ?, ?, ?, ?, ?)", P, E, WORKER, up, reg.clock.ms, bundleHash);
        throw new Error("deploy: the version was uploaded, then the deployment failed");
      }
      reg.clock.ms += 30_000;
      const v = cf.addVersion(WORKER, []);
      cf.deployNow(WORKER, [{ version_id: v, percentage: 100 }]);
      const map = JSON.parse(String(row!.dir_gen_map)) as { all?: [number, number]; b?: Record<string, [number, number]> };
      reports.set(v, { layout: "buckets", n: N, protocol: 1, gen: Number(row!.dir_gen), gens: { all: map.all?.[0] ?? 0, b: Object.fromEntries(Object.entries(map.b ?? {}).map(([b, [g]]) => [b, g])) }, born: false, instance: null });
      await recordDeploy(v);
    },
    log: (l) => log.push(l),
  };
  const env = async () => (await reg.exec("SELECT dir_gen, dir_gen_map, dir_op FROM environments"))[0]!;
  const facts = () => registryLosses(reg.exec, P, E, INC);
  return { reg, cf, rt, deps, log, deploys, deployFails, reports, recordDeploy, env, facts };
}

describe("reregister: refusals", () => {
  it("a global environment, a missing --yes, a split, a version this CLI did not upload: nothing bumped, the lock free", async () => {
    const g = await setup({ layout: "global" });
    await expect(reregisterCommand(g.deps, { yes: true })).rejects.toThrow(/is not bucketed: there is no generation to bump/);
    const w = await setup();
    await expect(reregisterCommand(w.deps, {})).rejects.toThrow(/every DO resets|every Durable Object resets and every WebSocket reconnects.*Re-run with --yes/s);
    await expect(reregisterCommand(w.deps, { yes: true, buckets: [N] })).rejects.toThrow(/--bucket takes bucket numbers 0\.\.3/);
    // A newer upload than the deployed version (or a split): refused.
    const v2 = w.cf.addVersion(WORKER, []);
    await expect(reregisterCommand(w.deps, { yes: true })).rejects.toThrow(/not the one deployed to 100%/);
    // Deployed, but by another tool (no bundle hash): its build cannot be re-deployed (K16).
    w.cf.deployNow(WORKER, [{ version_id: v2, percentage: 100 }]);
    await expect(reregisterCommand(w.deps, { yes: true })).rejects.toThrow(/was not uploaded by this CLI.*\(K16\)/);
    expect(await w.env()).toEqual({ dir_gen: 0, dir_gen_map: null, dir_op: null });
    expect((await w.facts()).rows).toEqual([]);
    expect(w.deploys).toEqual([]);
  });

  it("refused while another directory operation holds the lock", async () => {
    const w = await setup();
    await DirectoryLock.acquire(w.reg.exec, P, E, "migrate");
    await expect(reregisterCommand(w.deps, { yes: true })).rejects.toThrow(/lock/);
    expect((await w.env()).dir_gen).toBe(0);
  });
});

describe("reregister: the bump (§4.3)", () => {
  it("--bucket: g = 1 over its scope with each bucket's W, the loss recorded and sent to the root, the build re-deployed, deployed_at from dir_deployments", async () => {
    const w = await setup();
    // Bucket 3 holds 120,000 rows: W = 1,200 s; bucket 1 the floor.
    w.rt.s.buckets.get(3)!.rows = 120_000;
    expect(await reregisterCommand(w.deps, { yes: true, buckets: [3, 1, 3] })).toEqual({ gen: 1, loss: 1 });
    const map = JSON.stringify({ b: { "1": [1, 600], "3": [1, 1200] } });
    expect(await w.env()).toEqual({ dir_gen: 1, dir_gen_map: map, dir_op: null });
    expect(w.deploys).toEqual([{ holder: expect.stringMatching(/^reregister:/), bundleHash: HASH, gen: 1, map }]);
    // The loss row and the root's copy: the record first (the rebuild starts before the deploy), then deployedAt.
    const deployedAt = T0 + 30_000;
    expect(await w.facts()).toMatchObject({ since: 1, acked: 0, rows: [{ loss: 1, cause: "bump:1", kind: "bump", scope: "1,3", gen: 1, deployedAt }] });
    expect(w.rt.s.records).toEqual([{ cause: "bump:1", deployedAt: null }, { cause: "bump:1", deployedAt }]);
    expect(w.rt.s.losses!.rows).toEqual([{ loss: 1, cause: "bump:1", kind: "bump", scope: "1,3", gen: 1, at: expect.any(Number), deployedAt, ackFast: false, rebuilt: false }]);
    // W's read went to the scope buckets only.
    expect(w.rt.s.reads).toEqual(["?from=1&limit=3"]);
  });

  it("W reads the buckets' `shard_buckets` rows of the current incarnation only (slice 7a′1: the buckets write them)", async () => {
    const w = await setup();
    const row = (inc: string, b: number, shards: number) => w.reg.exec("INSERT INTO shard_buckets (project, env, incarnation, bucket, stats, at) VALUES (?, ?, ?, ?, ?, 1)", P, E, inc, b, JSON.stringify({ v: 1, shards, bytes: 0, kinds: {}, schemas: {} }));
    // An earlier incarnation's catalog held 900,000 rows in bucket 1; this one's bucket 2 holds 180,000.
    await row("an-earlier-incarnation", 1, 900_000);
    await row(INC, 2, 180_000);
    expect(await reregisterCommand(w.deps, { yes: true, buckets: [1, 2] })).toEqual({ gen: 1, loss: 1 });
    expect(await w.env()).toMatchObject({ dir_gen_map: JSON.stringify({ b: { "1": [1, 600], "2": [1, 1800] } }) });
  });

  it("a bump of every bucket: all = [g, max W], the per-bucket entries dropped; W never below its previous value", async () => {
    const w = await setup();
    w.rt.s.buckets.get(3)!.rows = 120_000;
    await reregisterCommand(w.deps, { yes: true, buckets: [3] });
    w.rt.s.buckets.get(3)!.rows = 0;
    expect(await reregisterCommand(w.deps, { yes: true })).toEqual({ gen: 2, loss: 2 });
    expect(await w.env()).toMatchObject({ dir_gen: 2, dir_gen_map: JSON.stringify({ all: [2, 1200] }) });
    expect((await w.facts()).rows.map((r) => [r.cause, r.scope])).toEqual([["bump:1", "3"], ["bump:2", "all"]]);
  });

  it("the map stays ≤ 1 KiB: past it, every entry is coalesced into all at the highest generation and window", () => {
    const w = (b: number) => (b === 7 ? 3600 : 600);
    expect(nextGenMap(null, 1, [7], w)).toBe(JSON.stringify({ b: { "7": [1, 3600] } }));
    expect(nextGenMap(JSON.stringify({ all: [1, 900], b: { "2": [1, 600] } }), 2, [7], w)).toBe(JSON.stringify({ all: [1, 900], b: { "2": [1, 600], "7": [2, 3600] } }));
    const many = Array.from({ length: 200 }, (_, b) => b);
    const big = nextGenMap(null, 3, many, w);
    expect(big.length).toBeLessThanOrEqual(GEN_MAP_MAX);
    expect(big).toBe(JSON.stringify({ all: [3, 3600] }));
  });

  it("status shows each scope bucket's progress and shed record while the bump is unacknowledged", async () => {
    const w = await setup();
    await reregisterCommand(w.deps, { yes: true, buckets: [2] });
    w.rt.s.buckets.set(2, { b: 2, rows: 10, atGen: { gen: 1, rows: 7 }, legacy: 1, bytes: 1, shed: [{ gen: 1, n: 2, lastAt: T0, watch: "running", watchAt: T0, startedAt: T0 }] });
    const lines = await bumpProgress(w.rt.admin, { n: N, losses: w.rt.s.losses });
    expect(lines).toEqual(["bump        loss 1 (generation 1, scope 2):", `  bucket 2: 7/10 rows at generation ≥ 1, 1 legacy; shed record n = 2, last ${new Date(T0).toISOString()}, watch running`]);
    w.rt.s.losses!.acked = 1;
    expect(await bumpProgress(w.rt.admin, { n: N, losses: w.rt.s.losses })).toEqual([]);
  });
});

describe("reregister: a crash at each step and the resume (one bump, never two)", () => {
  const steps: Array<[string, (w: Awaited<ReturnType<typeof setup>>) => void]> = [
    // After the batch that allocated the generation and inserted its loss: the loss counter's update.
    ["the loss counter", (w) => void (w.reg.crash.on = /UPDATE environments SET dir_loss_since/)],
    ["the root's copy", (w) => void (w.rt.s.down = true)],
    ["the deploy", (w) => void (w.deployFails.next = true)],
    ["deployed_at", (w) => void (w.reg.crash.on = /UPDATE dir_losses SET deployed_at/)],
  ];
  for (const [step, arm] of steps) {
    it(`a crash at ${step}: the re-run (taking over the crashed run's lock) finishes generation 1`, async () => {
      const w = await setup();
      arm(w);
      await expect(reregisterCommand(w.deps, { yes: true, buckets: [1] })).rejects.toThrow();
      // The generation is allocated: the lock stays held, so an ordinary `ember deploy` refuses until the bump is
      // finished (it would ship EMBER_DIR_GEN before or without its loss record otherwise).
      expect(await w.env()).toMatchObject({ dir_gen: 1, dir_op: expect.stringMatching(/^reregister:/) });
      expect(w.log.some((l) => /the bump is unfinished; the directory lock stays held/.test(l))).toBe(true);
      // A killed process leaves its lock too: the re-run takes either over (a resumable operation).
      await w.reg.exec("UPDATE environments SET dir_op = 'reregister:killed', dir_op_at = 1");
      // The buckets asked now are ignored: the bump left is finished as it was allocated.
      expect(await reregisterCommand(w.deps, { yes: true, buckets: [0, 2] })).toEqual({ gen: 1, loss: 1 });
      expect(await w.env()).toEqual({ dir_gen: 1, dir_gen_map: JSON.stringify({ b: { "1": [1, 600] } }), dir_op: null });
      const f = await w.facts();
      expect(f.rows).toMatchObject([{ loss: 1, cause: "bump:1", scope: "1", gen: 1, deployedAt: expect.any(Number) }]);
      expect(w.rt.s.losses!.rows).toMatchObject([{ loss: 1, cause: "bump:1", deployedAt: f.rows[0]!.deployedAt }]);
      expect(w.log.some((l) => /resuming the bump to generation 1 \(scope 1\); the buckets asked now are ignored/.test(l))).toBe(true);
      // Exactly one successful deploy, and its version's dir_deployments time is the loss's deployed_at.
      const [d] = await w.reg.exec("SELECT MIN(at) AS at FROM dir_deployments WHERE version_id = (SELECT version_id FROM deployments ORDER BY id DESC LIMIT 1)");
      expect(f.rows[0]!.deployedAt).toBe(Number(d!.at));
      // A further run is a new bump.
      expect(await reregisterCommand(w.deps, { yes: true, buckets: [1] })).toEqual({ gen: 2, loss: 2 });
    });
  }
});

describe("reregister: a resume after a deploy that succeeded (#368 m3)", () => {
  /** A bump of buckets 1 and 2 whose run died after its deploy went live, before the loss's `deployed_at`; a while passed. */
  const crashed = async (buckets: number[] = [1, 2]) => {
    const w = await setup();
    w.reg.crash.on = /UPDATE dir_losses SET deployed_at/;
    await expect(reregisterCommand(w.deps, { yes: true, ...(buckets.length ? { buckets } : {}) })).rejects.toThrow(/crash/);
    expect(w.deploys).toHaveLength(1);
    expect(await w.deps.versions()).toEqual({ deployed: "v2", latest: "v2" });
    w.reg.clock.ms += H;
    return w;
  };
  const v2 = (w: Awaited<ReturnType<typeof setup>>) => w.reports.get("v2") as VersionDirectory;

  for (const [what, buckets] of [["some buckets", [1, 2]], ["every bucket", []]] as const) {
    it(`a bump of ${what}: the live deploy is taken, not repeated, and its own time is the loss's deployed_at`, async () => {
      const w = await crashed([...buckets]);
      expect(await reregisterCommand(w.deps, { yes: true })).toEqual({ gen: 1, loss: 1 });
      expect(w.deploys).toHaveLength(1);
      expect(await w.deps.versions()).toEqual({ deployed: "v2", latest: "v2" });
      expect(await w.env()).toMatchObject({ dir_gen: 1, dir_op: null });
      // The deploy's time, not the resume's an hour later.
      expect((await w.facts()).rows).toMatchObject([{ loss: 1, cause: "bump:1", deployedAt: T0 + 30_000 }]);
      expect(w.rt.s.losses!.rows).toMatchObject([{ loss: 1, cause: "bump:1", deployedAt: T0 + 30_000 }]);
      expect(w.log.some((l) => /version v2, which is live, already carries generation 1 at 100%: not deployed again/.test(l))).toBe(true);
      // The next bump is new, and deploys.
      expect(await reregisterCommand(w.deps, { yes: true, buckets: [1] })).toEqual({ gen: 2, loss: 2 });
      expect(w.deploys).toHaveLength(2);
    });
  }

  const doubts: Array<[string, (w: Awaited<ReturnType<typeof setup>>) => unknown]> = [
    ["a newer version was uploaded", (w) => w.cf.addVersion(WORKER, [])],
    ["it was rolled back since", (w) => w.cf.deployNow(WORKER, [{ version_id: "v1", percentage: 100 }])],
    ["the deployed version shares traffic", (w) => w.cf.deployNow(WORKER, [{ version_id: "v2", percentage: 90 }, { version_id: "v1", percentage: 10 }])],
    ["the version has no dir_deployments row", (w) => w.reg.exec("DELETE FROM dir_deployments WHERE version_id = 'v2'")],
    ["its row is another incarnation's", (w) => w.reg.exec("UPDATE dir_deployments SET incarnation = 'other' WHERE version_id = 'v2'")],
    ["its row is not later than the allocation", (w) => w.reg.exec("UPDATE dir_deployments SET at = ? WHERE version_id = 'v2'", T0)],
    ["it carries the bump for one bucket of the scope only", (w) => w.reports.set("v2", { ...v2(w), gens: { all: 0, b: { "1": 1 } } })],
    ["it reports no per-bucket generations", (w) => w.reports.set("v2", (({ gens: _, ...rest }) => rest)(v2(w)))],
    ["it reports the global layout", (w) => w.reports.set("v2", { ...v2(w), layout: "global" })],
    ["it reports another number of buckets", (w) => w.reports.set("v2", { ...v2(w), n: N * 2 })],
    ["its capabilities could not be read", (w) => w.reports.set("v2", { error: "HTTP 503" })],
    ["reading them throws", (w) => void (w.deps.readVersion = async () => { throw new Error("socket hang up"); })],
    // Without the loss nothing says when the generation was allocated.
    [
      "the loss was never recorded",
      async (w) => {
        await w.reg.exec("DELETE FROM dir_losses");
        await w.reg.exec("UPDATE environments SET dir_loss_since = 0");
        w.rt.s.losses = null;
      },
    ],
  ];
  for (const [what, arm] of doubts) {
    it(`in doubt it deploys: ${what}`, async () => {
      const w = await crashed();
      await arm(w);
      expect(await reregisterCommand(w.deps, { yes: true })).toEqual({ gen: 1, loss: 1 });
      expect(w.deploys.map((d) => d.gen)).toEqual([1, 1]);
      const { deployed, latest } = await w.deps.versions();
      expect(deployed).toBe(latest);
      expect(deployed).not.toBe("v2");
      expect(await w.env()).toMatchObject({ dir_gen: 1, dir_op: null });
      expect((await w.facts()).rows).toMatchObject([{ loss: 1, cause: "bump:1", deployedAt: T0 + 30_000 + H + 30_000 }]);
    });
  }
});

describe("reregister: a resume whose pre-checks fail (Gitar r4851941372)", () => {
  it("the crashed deploy left a newer upload: the resume does not require the latest version at 100%, and finishes the bump", async () => {
    const w = await setup();
    w.deployFails.afterUpload = true;
    await expect(reregisterCommand(w.deps, { yes: true, buckets: [1] })).rejects.toThrow(/uploaded, then the deployment failed/);
    expect(await w.deps.versions()).toEqual({ deployed: "v1", latest: "v2" });
    expect(await w.env()).toMatchObject({ dir_gen: 1, dir_op: expect.stringMatching(/^reregister:/) });
    // The resume re-deploys the recorded build (K16) without asking for an `ember deploy` first.
    expect(await reregisterCommand(w.deps, { yes: true })).toEqual({ gen: 1, loss: 1 });
    expect(w.deploys.map((d) => [d.gen, d.bundleHash])).toEqual([
      [1, HASH],
      [1, HASH],
    ]);
    expect(await w.deps.versions()).toEqual({ deployed: "v3", latest: "v3" });
    expect(await w.env()).toMatchObject({ dir_gen: 1, dir_op: null });
    expect((await w.facts()).rows).toMatchObject([{ loss: 1, cause: "bump:1", scope: "1", deployedAt: T0 + 10_000 + 30_000 }]);
  });

  it("the root unreadable on the resume: the re-run fails and the lock stays held, so `ember deploy` keeps refusing", async () => {
    const w = await setup();
    w.reg.crash.on = /UPDATE environments SET dir_loss_since/;
    await expect(reregisterCommand(w.deps, { yes: true, buckets: [1] })).rejects.toThrow(/crash/);
    w.rt.s.rootDown = 1;
    await expect(reregisterCommand(w.deps, { yes: true })).rejects.toThrow(/directory_unavailable|could not be read/);
    expect(await w.env()).toMatchObject({ dir_gen: 1, dir_op: expect.stringMatching(/^reregister:/) });
    expect((await w.facts()).rows).toMatchObject([{ loss: 1, cause: "bump:1", deployedAt: null }]);
    expect(w.rt.s.losses).toBeNull();
    expect(w.deploys).toEqual([]);
    // The next re-run finishes it.
    expect(await reregisterCommand(w.deps, { yes: true })).toEqual({ gen: 1, loss: 1 });
    expect(await w.env()).toMatchObject({ dir_gen: 1, dir_op: null });
  });
});

describe("reregister: Mira's findings on #367", () => {
  it("a registry row with dir_buckets = 0 is refused before anything (no division by n, nothing bumped)", async () => {
    const w = await setup();
    await w.reg.exec("UPDATE environments SET dir_buckets = 0");
    await expect(reregisterCommand(w.deps, { yes: true })).rejects.toThrow(/is not bucketed: there is no generation to bump/);
    expect(await w.env()).toEqual({ dir_gen: 0, dir_gen_map: null, dir_op: null });
  });

  it("the root's last record (the deployment time) lost: the bump is finished, the lock released with a warning, and the next sync re-sends it", async () => {
    const w = await setup();
    w.rt.s.failDeployedAt = true;
    expect(await reregisterCommand(w.deps, { yes: true, buckets: [2] })).toEqual({ gen: 1, loss: 1 });
    expect(await w.env()).toMatchObject({ dir_gen: 1, dir_op: null });
    expect(w.log.some((l) => /warning: the directory root did not take loss 1's deployment time/.test(l))).toBe(true);
    const deployedAt = (await w.facts()).rows[0]!.deployedAt!;
    expect(w.rt.s.losses!.rows).toMatchObject([{ loss: 1, cause: "bump:1", deployedAt: null }]);
    // `ack-loss`'s and `ember deploy`'s re-send: the row the root holds without its deployment time goes again.
    expect(await syncRootLosses({ exec: w.reg.exec, project: P, env: E, incarnation: INC, admin: w.rt.admin })).toEqual({ records: 1, ack: null });
    expect(w.rt.s.losses!.rows).toMatchObject([{ loss: 1, cause: "bump:1", deployedAt }]);
    expect(await syncRootLosses({ exec: w.reg.exec, project: P, env: E, incarnation: INC, admin: w.rt.admin })).toEqual({ records: 0, ack: null });
  });

  it("readBuckets advances past what the runtime returned, not what it asked (a runtime capping pages below 64)", async () => {
    const w = await setup();
    w.rt.s.cap = 1;
    for (const b of [0, 1, 2, 3]) w.rt.s.buckets.get(b)!.shed.push({ gen: 5, n: b, lastAt: b, watch: "running", watchAt: b, startedAt: b });
    const got = await shedRecords(w.rt.admin, { gen: 5, scope: [0, 1, 2, 3], t0: null });
    expect([...got!].map(([b, r]) => [b, r?.n ?? null])).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
    expect(w.rt.s.reads).toEqual(["?from=0&limit=4", "?from=1&limit=3", "?from=2&limit=2", "?from=3&limit=1"]);
    // A bucket past the layout's last is never returned: it stays unread (no record), and the loop ends.
    expect([...(await shedRecords(w.rt.admin, { gen: 5, scope: [3, 9], t0: null }))!]).toEqual([
      [3, expect.objectContaining({ n: 3 })],
      [9, null],
    ]);
  });
});

describe("reregister: review A on #367", () => {
  const deployOpts = (w: Awaited<ReturnType<typeof setup>>, log: string[] = []) => ({ exec: w.reg.exec, client: {} as never, project: P, env: E, worker: WORKER, bundleProtocol: 1, gradual: false, readVersion: async () => ({ error: "x" }), log: (l: string) => void log.push(l) });

  it("M2 (P2): the generation and its loss are one batch: a crash on the loss's insert commits neither, so a broken lock and `ember deploy` ship no generation", async () => {
    const w = await setup();
    w.reg.crash.on = /INSERT INTO dir_losses/;
    await expect(reregisterCommand(w.deps, { yes: true, buckets: [1] })).rejects.toThrow(/crash/);
    // Nothing allocated: the lock is released (nothing is owed), no loss, the map untouched.
    expect(await w.env()).toEqual({ dir_gen: 0, dir_gen_map: null, dir_op: null });
    expect((await w.facts()).rows).toEqual([]);
    // What `migrate --unlock --yes` runs, then `ember deploy`: no EMBER_DIR_GEN to ship.
    await w.reg.exec("UPDATE environments SET dir_op = NULL, dir_op_at = NULL WHERE project = ? AND env = ?", P, E);
    const dd = await openDirectoryDeploy(deployOpts(w));
    expect(dd.secrets.EMBER_DIR_GEN).toBeUndefined();
    // The re-run is a fresh bump to generation 1.
    expect(await reregisterCommand(w.deps, { yes: true, buckets: [1] })).toEqual({ gen: 1, loss: 1 });
  });

  it("M2 (b): `ember deploy` refuses a generation with no bump:<g> loss in the incarnation (a pre-batch CLI's crash, a hand-edited registry), and ships one whose loss is recorded", async () => {
    const w = await setup();
    // A generation without its loss (the state the two-write allocation could leave), its lock broken.
    await w.reg.exec("UPDATE environments SET dir_gen = 1, dir_gen_map = ? WHERE project = ? AND env = ?", JSON.stringify({ b: { "1": [1, 600] } }), P, E);
    await expect(openDirectoryDeploy(deployOpts(w))).rejects.toThrow(/generation 1 has no recorded loss bump:1; nothing was uploaded\. Re-run `ember shards directory reregister --env prod --yes` to finish the bump/);
    // A loss of the same cause under another incarnation does not count.
    await w.reg.exec("INSERT INTO dir_losses (project, env, incarnation, loss, cause, kind, scope, gen, at) VALUES (?, ?, 'other', 1, 'bump:1', 'bump', '1', 1, 0)", P, E);
    await expect(openDirectoryDeploy(deployOpts(w))).rejects.toThrow(/has no recorded loss bump:1/);
    // `reregister` finishes it (a resume: the loss recorded, deployed, stamped); then a deploy ships it.
    expect(await reregisterCommand(w.deps, { yes: true })).toEqual({ gen: 1, loss: 1 });
    expect((await openDirectoryDeploy(deployOpts(w))).secrets.EMBER_DIR_GEN).toBe(JSON.stringify({ b: { "1": [1, 600] } }));
  });

  it("M2 (b) with the best-effort last record: a bump the registry finished but whose deployedAt the root never took deploys, and the deploy re-sends it", async () => {
    const w = await setup();
    w.rt.s.failDeployedAt = true;
    expect(await reregisterCommand(w.deps, { yes: true, buckets: [2] })).toEqual({ gen: 1, loss: 1 });
    expect(w.rt.s.losses!.rows).toMatchObject([{ cause: "bump:1", deployedAt: null }]);
    const dd = await openDirectoryDeploy({ ...deployOpts(w), admin: async () => w.rt.admin });
    expect(dd.secrets.EMBER_DIR_GEN).toBe(JSON.stringify({ b: { "2": [1, 600] } }));
    await dd.recorded("v9");
    expect(w.rt.s.losses!.rows).toMatchObject([{ cause: "bump:1", deployedAt: (await w.facts()).rows[0]!.deployedAt }]);
  });

  it("m2: shedRecords takes the bump's own generation in a bucket holding several, never a later one's", async () => {
    const w = await setup();
    const rec = (gen: number, n: number) => ({ gen, n, lastAt: n, watch: "running" as const, watchAt: n, startedAt: n });
    w.rt.s.buckets.get(0)!.shed.push(rec(2, 7), rec(1, 3));
    w.rt.s.buckets.get(1)!.shed.push(rec(2, 5));
    // Generation 1's record is n = 3 in bucket 0 (not generation 2's n = 7), and none in bucket 1 (not its n = 5).
    expect([...(await shedRecords(w.rt.admin, { gen: 1, scope: [0, 1], t0: null }))!].map(([b, r]) => [b, r?.n ?? null])).toEqual([
      [0, 3],
      [1, null],
    ]);
  });

  it("n3: status names a scope bucket the runtime did not report instead of throwing", async () => {
    const w = await setup();
    // The root's n (8) above the runtime's layout (N = 4): bucket 5 comes back in no page.
    const lines = await bumpProgress(w.rt.admin, { n: 8, losses: { acked: 0, rows: [{ loss: 1, cause: "bump:1", scope: "5", gen: 1 }] } });
    expect(lines).toEqual(["bump        loss 1 (generation 1, scope 5):", "  bucket 5: not reported by the runtime (its layout has fewer buckets than the directory root's n = 8)"]);
  });
});

describe("GET /shards/buckets on the CLI side (§6.2) and ack-loss's shed rule against it", () => {
  it("reads pages of ≤ 64 buckets with t0; null where it is not served; a bucket that answers an error throws", async () => {
    const w = await setup();
    w.rt.s.buckets.get(1)!.shed.push({ gen: 4, n: 1, lastAt: 5, watch: "stopped", watchAt: 6, startedAt: 2 });
    expect(await shedRecords(w.rt.admin, { gen: 4, scope: [1, 3], t0: 99 })).toEqual(
      new Map([
        [1, { gen: 4, n: 1, lastAt: 5, watch: "stopped", watchAt: 6, startedAt: 2 }],
        [3, null],
      ]),
    );
    expect(w.rt.s.reads).toEqual(["?from=1&limit=3&t0=99"]);
    w.rt.s.broken.add(3);
    await expect(readBuckets(w.rt.admin, [3])).rejects.toThrow(/bucket 3 could not be read/);
    w.rt.s.noBuckets = true;
    expect(await shedRecords(w.rt.admin, { gen: 4, scope: [1], t0: null })).toBeNull();
  });

  it("ack-loss after a reregister: refused while a scope bucket holds no shed record (even with --force), then after max(2W, 90 min) from its last record", async () => {
    const w = await setup();
    await reregisterCommand(w.deps, { yes: true, buckets: [0, 1] });
    const deployedAt = (await w.facts()).rows[0]!.deployedAt!;
    const bumped: VersionDirectory = { layout: "buckets", n: N, protocol: 1, gen: 1, gens: { all: 0, b: { "0": 1, "1": 1 } }, born: false, instance: null };
    const deps: AckLossDeps = {
      exec: w.reg.exec,
      project: P,
      env: E,
      admin: w.rt.admin,
      activeVersions: async () => (w.cf.history.get(WORKER)?.[0]?.versions ?? []).map((v) => v.version_id),
      readVersion: async () => bumped,
      history: async () => null,
      shed: (o) => shedRecords(w.rt.admin, o),
      log: () => {},
    };
    w.reg.clock.ms = deployedAt + 5 * H;
    // Review A B1: the root's occupancy rebuild of the scope has not finished (§4.5): refused, `--force` too.
    expect(w.rt.s.losses!.rows).toMatchObject([{ cause: "bump:1", rebuilt: false }]);
    await expect(ackLossCommand(deps, 1, { force: true })).rejects.toThrow(/loss 1: its occupancy rebuild has not finished/);
    w.rt.rebuild();
    // The progress read (with t0 = the deploy) found no record for generation 1 in bucket 1: unwaivable.
    w.rt.s.buckets.get(0)!.shed.push({ gen: 1, n: 0, lastAt: deployedAt, watch: "running", watchAt: deployedAt, startedAt: deployedAt });
    await expect(ackLossCommand(deps, 1, { force: true })).rejects.toThrow(/bucket 1 holds no shed record for generation 1/);
    expect(w.rt.s.reads.at(-1)).toBe(`?from=0&limit=2&t0=${deployedAt}`);
    // A version that does not carry generation 1 for bucket 1 is refused too.
    w.rt.s.buckets.get(1)!.shed.push({ gen: 1, n: 3, lastAt: deployedAt + 4 * H, watch: "running", watchAt: deployedAt + 4 * H, startedAt: deployedAt });
    const without = { ...bumped, gens: { all: 0, b: { "0": 1 } } };
    await expect(ackLossCommand({ ...deps, readVersion: async () => without }, 1)).rejects.toThrow(/does not carry the bump's generation 1 for bucket\(s\) 1/);
    // Bucket 1's last record 4 h after the deploy: held until then + 90 min.
    await expect(ackLossCommand(deps, 1)).rejects.toThrow(/bucket 1: max\(2W, 90 min\)/);
    w.reg.clock.ms = deployedAt + 4 * H + RETRY_MAX_MS;
    expect(await ackLossCommand(deps, 1)).toBe(1);
    expect(w.rt.s.losses!.acked).toBe(1);
  });
});
