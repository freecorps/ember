// #218 slice 4b1′ (docs/design/catalog.md §4.1, §7.4, §9.5; the re-plan under D-53, §1.5): the registry's directory
// columns and their NULL audit, the directory lock (a compare-and-set on `dir_op IS NULL`, no expiry, no fence), and
// `ember deploy` against the registry: every deploy refuses while the lock is held; a bucketed environment's deploy
// re-sends the directory secrets from the registry and verifies the active versions once its code is live, even when
// a later step failed; the reserved `vars`, the bucket-support refusal and `--gradual` (W10). Against the fake
// Cloudflare account (versions and deployments as the API keeps them) and its node:sqlite D1, whose clock is the
// test's.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseDirLayout } from "@freecorps/ember-server";
import { projectFrom, validateConfig, type EmberConfigFile, type Project } from "../src/config.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { directoryDrift, instanceHash, versionDirectoryReader, type VersionDirectory } from "../src/deploy/directory.ts";
import { D1_NOW_MS, DIRECTORY_COLUMNS, DirectoryLock, DirectoryLockError, migrateDirectoryRegistry, readDirectoryEnv, type RegistryExec } from "../src/directory-registry.ts";
import { D1Registry, REGISTRY_DDL } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `directory-deploy-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function repo(extra: Partial<EmberConfigFile> = {}, dir = join(root, `p${n++}`)): Project {
  mkdirSync(dir, { recursive: true });
  const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} }, ...extra });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config, null, 2));
  return projectFrom(dir, config);
}

const CODE = "export default { fetch() { return new Response('ok') } }";
const bundle = (directoryProtocol: number | null): NonNullable<DeployOptions["prebuilt"]> => ({
  build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null, directoryProtocol },
  hasCrons: false,
  schemaVersion: "a".repeat(64),
});

const W = "ember-chat-prod";
const BASE = `https://${W}.acme.workers.dev`;

/**
 * The fake account with a D1 clock the test sets (`clock.ms`), and the Worker's capabilities endpoint answering per
 * pinned version from the secrets that version was uploaded with (as the runtime reads them).
 */
function world() {
  const clock = { ms: 1_800_000_000_000 };
  const cf = fakeAccount({ namespaces: true, versions: true, d1Now: () => clock.ms });
  /** Each version's `capabilities.directory.protocol` (default 1: bucket support). */
  const protocolOf = new Map<string, number | null>();
  const caps: string[] = [];
  /** Called on every request before it is answered (a hook can land a "late" API step). */
  const hooks: Array<(path: string, init?: RequestInit) => void> = [];
  /** The Worker's unpinned admin endpoints (the directory root's `/shards/migration` and `/shards/losses`); null: 503. */
  const admin = { route: null as ((url: URL, init?: RequestInit) => Response) | null };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    for (const h of hooks) h(url.pathname, init);
    if (url.origin !== BASE) return cf.fetchImpl(input, init);
    if (admin.route && url.pathname.startsWith("/api/_ember/shards/")) return admin.route(url, init);
    const pin = /^ember-chat-prod="([^"]+)"$/.exec(new Headers(init?.headers).get("cloudflare-workers-version-overrides") ?? "")?.[1];
    const bindings = (pin && (cf.versionsOf.get(W)?.get(pin) as Array<{ type: string; name: string; text?: string }> | undefined)) || null;
    if (!pin || !bindings) return new Response("{}", { status: 503 });
    caps.push(pin);
    // A version without bucket support (protocol null): a runtime older than the catalog, no `directory` at all.
    if (protocolOf.get(pin) === null) return Response.json({ ok: true, level: 25, features: [], version: pin });
    const secret = (name: string) => bindings.find((b) => b.type === "secret_text" && b.name === name)?.text;
    const p = parseDirLayout(secret("EMBER_DIR_LAYOUT"));
    const layout = p && "layout" in p ? p.layout : null;
    // EMBER_DIR_GEN as §4.3 writes it (`{"all":[g,W],…}`): the generation of `all`.
    const gen = (JSON.parse(secret("EMBER_DIR_GEN") ?? "null") as { all?: [number, number] } | null)?.all?.[0] ?? 0;
    const id = secret("EMBER_INSTANCE_ID");
    const directory: VersionDirectory = {
      layout: layout ? "buckets" : "global",
      n: layout?.n ?? null,
      protocol: protocolOf.has(pin) ? protocolOf.get(pin)! : 1,
      gen: layout ? gen : 0,
      born: layout?.born ?? false,
      instance: id ? instanceHash(id) : null,
    };
    return Response.json({ ok: true, level: 25, features: [], version: pin, directory });
  }) as typeof fetch;
  const db = () => [...cf.dbs.values()][0]!.db;
  const sql = (q: string, ...p: Array<string | number | null>) => db().prepare(q).all(...p) as Array<Record<string, unknown>>;
  const exec: RegistryExec = async (q, ...p) => sql(q, ...(p as Array<string | number | null>));
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    clock.ms += ms;
  };
  const lines: string[] = [];
  const run = (project: Project, extra: Partial<DeployOptions> = {}) =>
    deploy(project, { env: "prod", token: "t", accountId: "acc", fetch: fetchImpl, sleep, adminToken: "admin", prebuilt: bundle(1), log: (l) => lines.push(l), ...extra });
  const envRow = () => sql("SELECT * FROM environments WHERE project = 'chat' AND env = 'prod'")[0]!;
  /**
   * Makes the environment bucketed in the registry (as a migration leaves it). The instance the first deploy reserved
   * and delivered stays (#218 4b3: another value there is a secret changed by hand, which the recreation check refuses).
   */
  const bucketed = (o: { born?: number; genMap?: string | null; gen?: number } = {}) => {
    sql(
      "UPDATE environments SET dir_layout = 'buckets', dir_buckets = 32, dir_incarnation = 'inc-1', dir_born = ?, dir_gen = ?, dir_gen_map = ? WHERE project = 'chat' AND env = 'prod'",
      o.born ?? 0, o.gen ?? 0, o.genMap ?? null,
    );
    // A generation is `reregister`'s, which records its loss `bump:<g>` in the same batch (review A M2: a deploy
    // refuses a generation without it).
    const g = o.gen ?? 0;
    if (g > 0) sql("INSERT INTO dir_losses (project, env, incarnation, loss, cause, kind, scope, gen, at, deployed_at) VALUES ('chat', 'prod', 'inc-1', ?, ?, 'bump', 'all', ?, 0, 0) ON CONFLICT DO NOTHING", g, `bump:${g}`, g);
  };
  /** The bindings of the last upload. */
  const lastUpload = () => cf.calls.findLast((c) => c.metadata)!.metadata.bindings as Array<{ type: string; name: string; text?: string }>;
  const uploads = () => cf.calls.filter((c) => c.method === "POST" && c.path === `/workers/scripts/${W}/versions`).length;
  const deploys = () => cf.calls.filter((c) => c.method === "POST" && c.path === `/workers/scripts/${W}/deployments`).length;
  /** D1 statements sent, in order (the registry's REST calls). */
  const statements = () => cf.calls.filter((c) => /\/d1\/database\/[^/]+\/query$/.test(c.path)).map((c) => String(c.json.sql));
  return { cf, clock, fetchImpl, protocolOf, caps, hooks, admin, sql, exec, sleep, sleeps, lines, run, envRow, bucketed, lastUpload, uploads, deploys, statements };
}

/**
 * A world whose Worker exists (a first deploy, `global`) and whose registry row is ready. Since #218 slice 8 a new
 * environment starts bucketed by default, so the first deploy pins `directory.layout: "global"` (an environment created
 * before slice 8); later deploys run the project as given.
 */
async function deployed(extra: Partial<EmberConfigFile> = {}) {
  const w = world();
  const project = repo(extra);
  const asked = project.config.directory;
  project.config.directory = { layout: "global" };
  await w.run(project);
  if (asked) project.config.directory = asked;
  else delete project.config.directory;
  w.lines.length = 0;
  w.sleeps.length = 0;
  return { ...w, project };
}

describe("the registry's directory columns (§7.4) and their NULL audit (m8)", () => {
  it("an existing registry gains every column; existing rows read 0 for the NOT NULL DEFAULT 0 ones and NULL for the others", async () => {
    const w = world();
    // A registry an older CLI made, with an environment row in it.
    const created = await w.cf.client.call<{ uuid: string }>("POST", "/d1/database", { name: "ember-registry" });
    const old = [...w.cf.dbs.values()][0]!.db;
    old.exec(REGISTRY_DDL.join(";\n"));
    old.prepare("INSERT INTO environments (project, env, worker, created_at, updated_at) VALUES ('chat', 'prod', ?, 1, 1)").run(W);
    old.prepare("INSERT INTO deployments (project, env, worker, at) VALUES ('chat', 'prod', ?, 1)").run(W);
    expect(created.uuid).toBeTruthy();
    // Read before the migration (a dry run opens it without DDL): every missing column is its NULL meaning.
    const before = await readDirectoryEnv(w.exec, "chat", "prod");
    expect(before).toEqual({ layout: "global", n: null, incarnation: null, born: false, pendingDefault: false, gen: 0, genMap: null, op: null, opAt: null, instanceId: null, instanceAt: 0, rootDoId: null, shardNsId: null });

    await D1Registry.open(w.cf.client);
    const env = w.envRow();
    const dep = w.sql("SELECT * FROM deployments")[0]!;
    for (const [table, column, decl] of DIRECTORY_COLUMNS) {
      const v = (table === "environments" ? env : dep)[column];
      expect(v, `${table}.${column}`).toBe(/NOT NULL DEFAULT 0/.test(decl) ? 0 : null);
    }
    // The NULL meanings are what the reader returns for that row.
    expect(await readDirectoryEnv(w.exec, "chat", "prod")).toEqual(before);
    // The NOT NULL ones refuse a NULL: counters compare and add without COALESCE.
    expect(() => w.sql("UPDATE environments SET dir_gen = NULL")).toThrow(/NOT NULL/);
    // The live-cutover columns of the earlier plan are not created (D-53: no lease, fence, spread or legacy phase).
    for (const gone of ["dir_fence", "dir_op_expires", "dir_spread_s", "dir_legacy", "dir_flip_at"]) expect(env, gone).not.toHaveProperty(gone);
    // The new tables, with their D1-stamped times.
    expect(w.sql("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('dir_losses', 'dir_deployments', 'shard_buckets') ORDER BY name").map((r) => r.name)).toEqual(["dir_deployments", "dir_losses", "shard_buckets"]);
    expect(w.sql(`SELECT ${D1_NOW_MS} AS t`)[0]!.t).toBe(w.clock.ms);
  });

  it("is idempotent and costs one read once migrated; a column another CLI just added is tolerated", async () => {
    const w = world();
    await D1Registry.open(w.cf.client);
    const from = w.statements().length;
    await D1Registry.open(w.cf.client);
    expect(w.statements().slice(from).filter((q) => /^ALTER/.test(q))).toEqual([]);
    expect(w.statements().slice(from).filter((q) => /pragma_table_info/.test(q))).toHaveLength(1);
    // The tables' DDL rides in the registry's own DDL batch: two statements per open in all.
    expect(w.statements().slice(from)).toHaveLength(2);
    // A racing CLI added `dir_op` between our read and our ALTER: "duplicate column name" is the same outcome.
    const stale: RegistryExec = async (q, ...p) => (/pragma_table_info\('environments'\)/.test(q) ? (await w.exec(q, ...p)).filter((r) => r.name !== "dir_op") : w.exec(q, ...p));
    expect(await migrateDirectoryRegistry(stale)).toEqual([]);
  });
});

describe("the directory lock (re-plan §1.1 step 1)", () => {
  async function registry() {
    const w = world();
    await D1Registry.open(w.cf.client);
    w.sql("INSERT INTO environments (project, env, worker, created_at, updated_at) VALUES ('chat', 'prod', ?, 1, 1)", W);
    return w;
  }

  it("a compare-and-set on dir_op IS NULL, D1-stamped; a second operation is refused, naming the holder; the release frees it", async () => {
    const w = await registry();
    const a = await DirectoryLock.acquire(w.exec, "chat", "prod", "migrate");
    expect(a.holder).toMatch(/^migrate:[0-9a-f-]{36}$/);
    expect(w.envRow()).toMatchObject({ dir_op: a.holder, dir_op_at: w.clock.ms });
    await expect(DirectoryLock.acquire(w.exec, "chat", "prod", "reregister")).rejects.toThrow(new RegExp(`chat/prod: migrate holds the directory lock since ${new Date(w.clock.ms).toISOString()}`));
    await expect(DirectoryLock.acquire(w.exec, "chat", "prod", "reregister")).rejects.toBeInstanceOf(DirectoryLockError);
    expect(await a.release()).toBe(true);
    expect(w.envRow()).toMatchObject({ dir_op: null, dir_op_at: null });
    // A release whose lock was broken meanwhile (and taken by another operation) leaves the other's lock alone.
    const b = await DirectoryLock.acquire(w.exec, "chat", "prod", "migrate");
    w.sql("UPDATE environments SET dir_op = NULL, dir_op_at = NULL");
    const c = await DirectoryLock.acquire(w.exec, "chat", "prod", "ack-loss");
    expect(await b.release()).toBe(false);
    expect(w.envRow()).toMatchObject({ dir_op: c.holder });
  });

  it("a lost answer (the UPDATE committed, its re-send matched nothing) adopts its own lock (review A6)", async () => {
    const w = await registry();
    // The client re-sends the statement after a lost answer: the first send commits, the re-send's answer is the one
    // the CLI sees (no row, the lock being held by then).
    const resend: RegistryExec = async (q, ...p) => {
      if (/^UPDATE environments SET dir_op = \?, dir_op_at/.test(q)) await w.exec(q, ...p);
      return w.exec(q, ...p);
    };
    const a = await DirectoryLock.acquire(resend, "chat", "prod", "migrate");
    expect(w.envRow()).toMatchObject({ dir_op: a.holder });
    expect(await a.release()).toBe(true);
    // Another operation's lock is still refused: only this attempt's own value is adopted.
    const b = await DirectoryLock.acquire(w.exec, "chat", "prod", "reregister");
    await expect(DirectoryLock.acquire(resend, "chat", "prod", "migrate")).rejects.toThrow(/reregister holds the directory lock/);
    expect(w.envRow()).toMatchObject({ dir_op: b.holder });
  });
});

describe("ember deploy against the registry", () => {
  it("a bucketed environment: re-sends the directory secrets from the registry, takes no lock, and verifies the active versions", async () => {
    const w = await deployed();
    w.bucketed({ born: 1, genMap: '{"all":[1,60]}', gen: 1 });
    const instance = String(w.envRow().instance_id);
    const before = w.cf.deployments.get(W)!.versions[0]!.version_id;
    const r = await w.run(w.project);
    const sent = Object.fromEntries(w.lastUpload().filter((b) => b.type === "secret_text").map((b) => [b.name, b.text]));
    expect(sent).toMatchObject({ EMBER_DIR_LAYOUT: "buckets:32:inc-1:born", EMBER_DIR_GEN: '{"all":[1,60]}', EMBER_INSTANCE_ID: instance });
    // No spread field since #218 R: the runtime's parser reads the three fields and `born`.
    expect(parseDirLayout(sent.EMBER_DIR_LAYOUT)).toEqual({ layout: { layout: "buckets", n: 32, incarnation: "inc-1", born: true } });
    expect(w.lines).toContain("  directory: re-sending EMBER_DIR_LAYOUT (buckets:32:inc-1:born), EMBER_DIR_GEN, EMBER_INSTANCE_ID from the registry");
    expect(w.envRow()).toMatchObject({ dir_op: null, dir_op_at: null });
    // The recreation check read the version deployed before (#218 4b3), the post-deploy verification the new one,
    // each pinned to it, and found them as the registry says.
    expect(w.caps).toEqual([before, r.versionId]);
    expect(w.lines.filter((l) => /post-deploy verification/.test(l))).toEqual([]);
    // #218 slice 5a′: the version's `dir_deployments` row (the holding period's fallback), D1-stamped.
    expect(w.sql("SELECT incarnation, version_id, at FROM dir_deployments")).toEqual([{ incarnation: "inc-1", version_id: r.versionId, at: w.clock.ms }]);
  });

  it("a bucketed environment whose root is behind the registry's losses: the losses and the latest ack (its stored flag) re-sent (BB5); a root that fails is a warning", async () => {
    const w = await deployed();
    w.bucketed();
    w.sql("INSERT INTO dir_losses (project, env, incarnation, loss, cause, kind, scope, gen, at, deployed_at, ack_fast) VALUES ('chat', 'prod', 'inc-1', 1, 'flip:inc-1', 'legacy', 'all', NULL, 5, NULL, 1)");
    w.sql("UPDATE environments SET dir_loss_since = 1, dir_loss_acked = 1 WHERE project = 'chat' AND env = 'prod'");
    const posts: unknown[] = [];
    let losses: { since: number; acked: number; rows: unknown[] } | null = null;
    let down = true;
    w.admin.route = (url, init) => {
      if (url.pathname === "/api/_ember/shards/migration") return Response.json({ ok: true, layout: "buckets", n: 32, incarnation: "inc-1", root: "decided", dirDoId: "r", maxRowid: 0, state: "open", losses });
      if (down) return Response.json({ ok: false, error: { code: "directory_unavailable", message: "down" } }, { status: 503 });
      const body = JSON.parse(String(init?.body)) as { record?: { loss: number; cause: string }; ack?: { loss: number } };
      posts.push(body);
      losses ??= { since: 0, acked: 0, rows: [] };
      if (body.record) losses = { ...losses, since: body.record.loss, rows: [...losses.rows, { ...body.record, ackFast: false }] };
      if (body.ack) losses = { ...losses, acked: body.ack.loss };
      return Response.json({ ok: true, since: losses.since, acked: losses.acked });
    };
    await w.run(w.project);
    expect(w.lines.some((l) => /^ {2}warning: the directory root's loss re-send did not complete \(.*down.*\); the next deploy or `ember shards directory ack-loss` re-sends$/.test(l))).toBe(true);
    expect(posts).toEqual([]);
    down = false;
    w.lines.length = 0;
    await w.run(w.project);
    expect(posts).toEqual([{ record: { loss: 1, cause: "flip:inc-1", kind: "legacy", scope: "all", gen: null, at: 5, deployedAt: null } }, { ack: { loss: 1, fast: true } }]);
    expect(w.lines).toContain("  directory root: 1 loss record(s) and the ack of loss 1 re-sent (it was behind the registry)");
    // Level: nothing more is sent.
    await w.run(w.project);
    expect(posts).toHaveLength(2);
  });

  it("a dir_deployments row that cannot be written still re-sends the losses to a root that is behind (Mira on #365); each outcome is reported", async () => {
    const w = await deployed();
    w.bucketed();
    w.sql("INSERT INTO dir_losses (project, env, incarnation, loss, cause, kind, scope, gen, at, deployed_at, ack_fast) VALUES ('chat', 'prod', 'inc-1', 1, 'flip:inc-1', 'legacy', 'all', NULL, 5, NULL, 0)");
    w.sql("UPDATE environments SET dir_loss_since = 1 WHERE project = 'chat' AND env = 'prod'");
    w.sql("CREATE TRIGGER refuse_anchor BEFORE INSERT ON dir_deployments BEGIN SELECT RAISE(ABORT, 'anchor refused'); END");
    const posts: unknown[] = [];
    let losses: { since: number; acked: number; rows: unknown[] } | null = null;
    w.admin.route = (url, init) => {
      if (url.pathname === "/api/_ember/shards/migration") return Response.json({ ok: true, layout: "buckets", n: 32, incarnation: "inc-1", root: "decided", dirDoId: "r", maxRowid: 0, state: "open", losses });
      const body = JSON.parse(String(init?.body)) as { record?: { loss: number } };
      posts.push(body);
      losses ??= { since: 0, acked: 0, rows: [] };
      if (body.record) losses = { ...losses, since: body.record.loss, rows: [...losses.rows, { ...body.record, ackFast: false }] };
      return Response.json({ ok: true, since: losses.since, acked: losses.acked });
    };
    await w.run(w.project);
    expect(w.sql("SELECT version_id FROM dir_deployments")).toEqual([]);
    expect(w.lines.filter((l) => /dir_deployments row/.test(l))).toEqual([expect.stringMatching(/^ {2}warning: the version's dir_deployments row was not recorded \(.*anchor refused.*\); a loss's holding period reads the deployments history, else the next deploy's row$/)]);
    expect(posts).toEqual([{ record: { loss: 1, cause: "flip:inc-1", kind: "legacy", scope: "all", gen: null, at: 5, deployedAt: null } }]);
    expect(w.lines).toContain("  directory root: 1 loss record(s) re-sent (it was behind the registry)");
  });

  it("a Script PUT (settings change) carries the secrets too", async () => {
    const w = await deployed({ limits: { cpuMs: 50 } });
    w.bucketed();
    const instance = String(w.envRow().instance_id);
    const r = await w.run(repo({ ...(JSON.parse(readFileSync(w.project.configPath, "utf8")) as Partial<EmberConfigFile>), limits: { cpuMs: 60 } }, w.project.root));
    expect(r.plan.strategy).toBe("settings-change");
    const sent = Object.fromEntries(w.lastUpload().filter((b) => b.type === "secret_text").map((b) => [b.name, b.text]));
    expect(sent).toMatchObject({ EMBER_DIR_LAYOUT: "buckets:32:inc-1", EMBER_INSTANCE_ID: instance });
    expect(w.lines.filter((l) => /post-deploy verification/.test(l))).toEqual([]);
  });

  it("a drift another tool leaves is reported by the verification; a version without bucket support is named as such", async () => {
    const w = await deployed();
    w.bucketed();
    // Another tool deploys a version without the directory secrets right after this deploy's deploy call.
    const late = (id: string, protocol?: null) =>
      w.hooks.push((_p, init) => {
        if (typeof init?.body === "string" && /INSERT INTO deployments/.test(init.body) && !w.cf.versionsOf.get(W)!.has(id)) {
          w.cf.versionsOf.get(W)!.set(id, []);
          if (protocol === null) w.protocolOf.set(id, null);
          w.cf.deployNow(W, [{ version_id: id, percentage: 100 }]);
        }
      });
    late("late");
    await w.run(w.project);
    // The late version carries no secret at all: its instance drifts too (the registry holds the delivered one, 4b3).
    const hash = instanceHash(String(w.envRow().instance_id));
    expect(w.lines.filter((l) => /post-deploy verification/.test(l))).toEqual([
      `  warning: post-deploy verification: version late drifts from the registry: layout "global" (registry: "buckets"), n null (registry: 32), instance null (registry: "${hash}"); the next \`ember deploy\` re-sends the directory secrets`,
    ]);
    w.lines.length = 0;
    w.hooks.length = 0;
    late("old", null);
    await w.run(w.project);
    expect(w.lines.filter((l) => /post-deploy verification/.test(l))).toEqual([expect.stringMatching(/version old has no bucket support \(deployed by another tool\); the next `ember deploy` replaces it$/)]);
  });

  it("no drift: the verification is silent; an unreadable version is reported as not verified", async () => {
    const w = await deployed();
    w.bucketed();
    await w.run(w.project);
    expect(w.lines.filter((l) => /post-deploy verification/.test(l))).toEqual([]);
    w.lines.length = 0;
    await w.run(w.project, { adminToken: undefined as unknown as string });
    expect(w.lines.filter((l) => /post-deploy verification/.test(l))).toEqual([expect.stringMatching(/could not be read \(no admin token/)]);
  });

  it("the verification runs when a later step fails, and a verification that cannot run has its own message (review A5)", async () => {
    const w = await deployed();
    w.bucketed();
    // The registry record (after the deploy call) fails: the deploy fails, its code is live, the verification runs.
    w.hooks.push((_p, init) => {
      if (typeof init?.body === "string" && /INSERT INTO deployments/.test(init.body)) throw new TypeError("fetch failed");
    });
    const before = w.cf.deployments.get(W)!.versions[0]!.version_id;
    await expect(w.run(w.project)).rejects.toThrow(/fetch failed/);
    const live = w.cf.deployments.get(W)!.versions[0]!.version_id;
    expect(live).not.toBe(before);
    // The recreation check's read of the version deployed before (#218 4b3), then the verification's.
    expect(w.caps).toEqual([before, live]);
    // The verification's own read fails: a warning of its own, and the deploy succeeds.
    w.hooks.length = 0;
    let posted = false;
    w.hooks.push((path, init) => {
      if (init?.method === "POST" && path.endsWith(`/workers/scripts/${W}/deployments`)) posted = true;
      else if (posted && (init?.method ?? "GET") === "GET" && path.endsWith(`/workers/scripts/${W}/deployments`)) throw new TypeError("fetch failed");
    });
    w.lines.length = 0;
    await w.run(w.project);
    expect(w.lines.filter((l) => /verification/.test(l))).toEqual([expect.stringMatching(/^ {2}warning: the post-deploy verification could not run \(.*fetch failed.*\); the deploy itself is done$/)]);
  });

  it("refuses while a directory operation holds the lock, before any upload, bucketed or global; deploys once it is released", async () => {
    for (const layout of ["global", "buckets"]) {
      const w = await deployed();
      if (layout === "buckets") w.bucketed();
      const lock = await DirectoryLock.acquire(w.exec, "chat", "prod", "migrate");
      const uploads = w.uploads();
      await expect(w.run(w.project)).rejects.toThrow(new RegExp(`chat/prod: migrate holds the directory lock since ${new Date(w.clock.ms).toISOString()}`));
      expect(w.uploads()).toBe(uploads);
      await lock.release();
      await w.run(w.project);
      expect(w.uploads()).toBe(uploads + 1);
    }
  });

  it("refuses a bucketed environment whose registry layout is incomplete", async () => {
    const w = await deployed();
    w.bucketed();
    w.sql("UPDATE environments SET dir_incarnation = NULL");
    await expect(w.run(w.project)).rejects.toThrow(/the registry's bucketed layout is incomplete/);
  });

  it("a global environment: one read of the registry row, nothing re-sent, nothing verified; the recreation check reads the deployed version", async () => {
    const w = await deployed();
    const before = w.cf.deployments.get(W)!.versions[0]!.version_id;
    const from = w.statements().length;
    await w.run(w.project);
    expect(w.statements().slice(from).filter((q) => /^SELECT \* FROM environments WHERE/.test(q))).toHaveLength(1);
    expect(w.statements().slice(from).filter((q) => /dir_op/.test(q))).toEqual([]);
    // #218 slice 5a′: no loss read, no deployment row, no root call.
    expect(w.statements().slice(from).filter((q) => !/^CREATE /.test(q) && /dir_losses|dir_deployments|dir_loss_/.test(q))).toEqual([]);
    // The instance the first deploy delivered is kept by `keep_bindings`, never re-sent; nothing is written.
    expect(w.statements().slice(from).filter((q) => /instance_id|shard_ns_id/.test(q))).toEqual([]);
    expect(w.lastUpload().some((b) => b.name.startsWith("EMBER_DIR") || b.name === "EMBER_INSTANCE_ID")).toBe(false);
    // #218 4b3: one capabilities read, pinned to the version deployed before (the recreation check, §7.3).
    expect(w.caps).toEqual([before]);
  });

  it("a registry row removed between the claim and the read is no directory state", async () => {
    const w = await deployed();
    const del: RegistryExec = async (q, ...p) => (/^SELECT \* FROM environments WHERE/.test(q) ? [] : w.exec(q, ...p));
    const { openDirectoryDeploy } = await import("../src/deploy/directory.ts");
    const d = await openDirectoryDeploy({ exec: del, client: w.cf.client, project: "chat", env: "prod", worker: W, bundleProtocol: null, gradual: true, readVersion: async () => ({ error: "unused" }), log: () => {} });
    expect(d.secrets).toEqual({});
  });

  it("without a registry nothing is read (deploy({ registry: false }) is unchanged)", async () => {
    const w = await deployed();
    const from = w.statements().length;
    await w.run(w.project, { registry: false });
    expect(w.statements().slice(from)).toEqual([]);
  });
});

describe("a migration's deploy: the stale-upload re-checks (§4.1 rule 2) fail closed (#351)", () => {
  const VERSIONS = `/workers/scripts/${W}/versions`;
  const DEPLOYMENTS = `/workers/scripts/${W}/deployments`;
  /** An unreadable answer (503: the client retries it; 403: it does not). */
  const failing = (status = 503) => Response.json({ success: false, errors: [{ code: 10013, message: "unavailable" }], result: null }, { status });
  /** A migration's deploy under its lock; `answer` replaces one Cloudflare read (null: as the account answers). */
  async function migrationDeploy(answer: (url: URL, method: string, deployed: number) => Response | null) {
    const w = await deployed();
    const lock = await DirectoryLock.acquire(w.exec, "chat", "prod", "migrate");
    const before = w.deploys();
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      return answer(url, init?.method ?? "GET", w.deploys() - before) ?? w.fetchImpl(input, init);
    }) as typeof fetch;
    const result = await w.run(w.project, { fetch: fetchImpl, directory: { holder: lock.holder, bundleHash: "f".repeat(64) } }).then(() => null, (e: unknown) => e as Error);
    return { error: result, deploys: w.deploys() - before };
  }
  const latest = (u: URL, m: string) => m === "GET" && u.pathname.endsWith(VERSIONS) && u.searchParams.get("per_page") === "1";
  const active = (u: URL, m: string, deployed: number) => m === "GET" && u.pathname.endsWith(DEPLOYMENTS) && deployed > 0;

  it("before the deployment: its own upload deploys; a newer version or an unreadable list refuses, each with its message", async () => {
    expect(await migrationDeploy(() => null)).toEqual({ error: null, deploys: 1 });
    const newer = await migrationDeploy((u, m) => (latest(u, m) ? Response.json({ success: true, errors: [], messages: [], result: { items: [{ id: "v-someone-else" }] } }) : null));
    expect(newer.error?.message).toMatch(/another version was uploaded after/);
    expect(newer.deploys).toBe(0);
    const unreadable = await migrationDeploy((u, m) => (latest(u, m) ? failing() : null));
    expect(unreadable.error?.message).toMatch(/cannot read the Worker's latest version/);
    expect(unreadable.deploys).toBe(0);
  });

  it("after it: another version deployed is sent once more then refused; an unreadable list is its own refusal, not another deploy", async () => {
    const other = await migrationDeploy((u, m, d) => (active(u, m, d) ? Response.json({ success: true, errors: [], messages: [], result: { deployments: [{ versions: [{ version_id: "v-other", percentage: 100 }] }] } }) : null));
    expect(other.error?.message).toMatch(/is not the deployed version after deploying it twice \(another deploy ran meanwhile\)/);
    expect(other.deploys).toBe(2);
    const unreadable = await migrationDeploy((u, m, d) => (active(u, m, d) ? failing() : null));
    expect(unreadable.error?.message).toMatch(/cannot tell which single version is deployed .* \(the deployments list is unreadable or split\)/);
    expect(unreadable.deploys).toBe(2);
    // A newer upload deployed by another tool meanwhile: the re-send's own stale-upload re-check refuses it, so that
    // version is never overwritten.
    const overwritten = await migrationDeploy((u, m, d) =>
      active(u, m, d) ? Response.json({ success: true, errors: [], messages: [], result: { deployments: [{ versions: [{ version_id: "v-newer", percentage: 100 }] }] } }) : latest(u, m) && d > 0 ? Response.json({ success: true, errors: [], messages: [], result: { items: [{ id: "v-newer" }] } }) : null,
    );
    expect(overwritten.error?.message).toMatch(/another version was uploaded after .*: the migration's deploy stops before deploying it again/);
    expect(overwritten.deploys).toBe(1);
    // Unreadable once (not retried by the client), then its own version: the re-deploy and its read settle it.
    let reads = 0;
    const once = await migrationDeploy((u, m, d) => (active(u, m, d) && reads++ === 0 ? failing(403) : null));
    expect(once).toEqual({ error: null, deploys: 2 });
  });
});

describe("bucket support on a bucketed environment (§9.5, W10)", () => {
  it("a bundle without bucket support is refused, before any upload", async () => {
    const w = await deployed();
    w.bucketed();
    const uploads = w.uploads();
    await expect(w.run(w.project, { prebuilt: bundle(null) })).rejects.toThrow(/chat\/prod is bucketed, and this bundle's @freecorps\/ember-runtime has no bucket support/);
    await expect(w.run(w.project, { prebuilt: bundle(null), gradual: 10 })).rejects.toThrow(/has no bucket support/);
    expect(w.uploads()).toBe(uploads);
    // On a global environment it deploys as before.
    const g = await deployed();
    await g.run(g.project, { prebuilt: bundle(null) });
  });

  it("the dir_deployments anchor follows what went live, not the flag: --gradual 100 writes it, a split does not (Gitar on #365)", async () => {
    const w = await deployed();
    w.bucketed();
    const full = await w.run(w.project, { gradual: 100 });
    expect(w.cf.deployments.get(W)!.versions.map((v) => v.version_id)).toEqual([full.versionId]);
    expect(w.sql("SELECT version_id FROM dir_deployments WHERE version_id = ?", full.versionId)).toEqual([{ version_id: full.versionId }]);
    const split = await w.run(w.project, { gradual: 10 });
    expect(w.cf.deployments.get(W)!.versions).toHaveLength(2);
    expect(w.sql("SELECT version_id FROM dir_deployments WHERE version_id = ?", split.versionId)).toEqual([]);
  });

  it("--gradual is refused only on a bucket-support difference or a common protocol below P_FLOOR, and fail closed", async () => {
    const w = await deployed();
    w.bucketed();
    // Both bucket-aware, protocol 1: allowed.
    await w.run(w.project, { gradual: 10 });
    const split = w.cf.deployments.get(W)!.versions.map((v) => v.version_id);
    expect(split).toHaveLength(2);
    // A split is not a deployment of the new version alone: no `dir_deployments` row (review A on #365, m4).
    expect(w.sql("SELECT version_id FROM dir_deployments WHERE version_id IN (?, ?)", ...split)).toEqual([]);
    // An active version without bucket support: refused, nothing uploaded.
    for (const v of split) w.protocolOf.set(v, null);
    let uploads = w.uploads();
    await expect(w.run(w.project, { gradual: 10 })).rejects.toThrow(/differ in bucket support/);
    expect(w.uploads()).toBe(uploads);
    // A common protocol below the floor.
    for (const v of split) w.protocolOf.set(v, 0);
    await expect(w.run(w.project, { gradual: 10 })).rejects.toThrow(/lowest common directory protocol, 0, is below 1/);
    // Capabilities that cannot be read: refused (fail closed).
    uploads = w.uploads();
    await expect(w.run(w.project, { gradual: 10, adminToken: undefined as unknown as string })).rejects.toThrow(/could not be read \(no admin token/);
    expect(w.uploads()).toBe(uploads);
    // Without --gradual the same environment deploys (a full deploy needs no common protocol).
    await w.run(w.project);
  });
});

describe("reserved names (§15 row 12)", () => {
  it("ember.json vars refuses EMBER_DIR* and EMBER_INSTANCE_ID before any Cloudflare call", async () => {
    for (const name of ["EMBER_DIR_LAYOUT", "EMBER_DIR_GEN", "EMBER_DIRECTORY", "EMBER_INSTANCE_ID"]) {
      const w = world();
      const project = repo({ environments: { prod: { vars: { [name]: "x" } } } });
      await expect(w.run(project)).rejects.toThrow(new RegExp(`ember.json vars: ${name} is a name the shard catalog reserves`));
      expect(w.cf.calls).toEqual([]);
    }
    const w = world();
    await w.run(repo({ environments: { prod: { vars: { EMBER_INSTANCE: "fine", MY_DIR: "fine" } } } }));
  });
});

describe("the drift comparison (Y4)", () => {
  const reg = { layout: "buckets" as const, n: 32, incarnation: "inc", born: true, gen: 2, genMap: null, op: null, opAt: null, instanceId: "i", instanceAt: 0, rootDoId: null, shardNsId: null, pendingDefault: false };
  it("compares layout, n, generation, born and the instance hash (an older runtime's spread_s is not compared)", () => {
    const same: VersionDirectory = { layout: "buckets", n: 32, protocol: 1, gen: 2, born: true, instance: instanceHash("i") };
    expect(directoryDrift(same, reg)).toEqual([]);
    expect(directoryDrift({ ...same, ...({ spread_s: 3600 } as object) } as VersionDirectory, reg)).toEqual([]);
    expect(directoryDrift({ ...same, gen: 3, born: false }, reg)).toEqual(["gen 3 (registry: 2)", "born false (registry: true)"]);
    expect(directoryDrift({ ...same, instance: null }, reg)).toEqual([`instance null (registry: "${instanceHash("i")}")`]);
    expect(directoryDrift({ ...same, layout: "global", n: null, gen: 0, born: false }, { ...reg, layout: "global", n: null, born: false })).toEqual([]);
  });
  it("reads a version's directory only as that version (fail closed otherwise)", async () => {
    const answer = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;
    const read = (f: typeof fetch) => versionDirectoryReader({ worker: W, adminToken: "a", url: async () => BASE, fetch: f });
    expect(await read(answer({ ok: true, version: "v9" }))("v1")).toEqual({ error: "answered as version v9" });
    expect(await read(answer({ ok: true, version: "v1" }))("v1")).toMatchObject({ layout: "global", protocol: null });
    // Nothing but a Worker name and a version id goes into the version-override header.
    expect(await read(answer({ ok: true, version: 'v1"' }))('v1"')).toEqual({ error: "not a Worker name and version id" });
    expect(await read(answer({ ok: true, version: "v1\n" }))("v1\n")).toEqual({ error: "not a Worker name and version id" });
  });
});

describe("new environments start bucketed (#218 slice 8, §9.1 'New environments', K6, X-m2, X-m7)", () => {
  /** A bundle whose schema has two shard kinds (their sentinels, §7.3). */
  const withKinds = (p: number | null) => ({ ...bundle(p), schema: { tables: {}, shards: { org: {}, team: {} } } as unknown as NonNullable<NonNullable<DeployOptions["prebuilt"]>["schema"]> });
  const sentinels = (w: ReturnType<typeof world>) => w.sql("SELECT shard FROM shards WHERE project = 'chat' AND env = 'prod' ORDER BY shard").map((r) => String(r.shard));
  const secretOf = (w: ReturnType<typeof world>, name: string) => w.lastUpload().find((b) => b.type === "secret_text" && b.name === name)?.text;

  it("a first deploy with a registry: the Script PUT carries the layout with born; the registry records it with the sentinels; the next deploy re-sends it, no drift", async () => {
    const w = world();
    const project = repo();
    await w.run(project, { prebuilt: withKinds(1) });
    const row = w.envRow();
    expect(row).toMatchObject({ dir_layout: "buckets", dir_buckets: 32, dir_born: 1, dir_pending_default: 0 });
    const inc = String(row.dir_incarnation);
    expect(inc).toMatch(/^i[0-9a-f]{20}$/);
    // The first upload is the Script PUT that creates the Worker: it already carries the layout, born, and the instance.
    const first = w.cf.calls.find((c) => c.metadata)!;
    expect(first.method).toBe("PUT");
    const secrets = Object.fromEntries((first.metadata.bindings as Array<{ type: string; name: string; text?: string }>).filter((b) => b.type === "secret_text").map((b) => [b.name, b.text]));
    expect(secrets.EMBER_DIR_LAYOUT).toBe(`buckets:32:${inc}:born`);
    expect(parseDirLayout(secrets.EMBER_DIR_LAYOUT)).toEqual({ layout: { layout: "buckets", n: 32, incarnation: inc, born: true } });
    expect(secrets.EMBER_INSTANCE_ID).toBe(row.instance_id);
    // The sentinels of the schema's kinds (an older CLI's whole-catalog commands fail closed on them, §9.4).
    expect(sentinels(w)).toEqual(["org:_ember catalog moved, upgrade the ember CLI", "team:_ember catalog moved, upgrade the ember CLI"]);
    expect(w.lines.some((l) => l.includes("a new environment, born bucketed (N = 32"))).toBe(true);
    // The next deploy: the same layout re-sent from the registry, nothing reserved again, verified without drift.
    w.lines.length = 0;
    await w.run(project, { prebuilt: withKinds(1) });
    expect(secretOf(w, "EMBER_DIR_LAYOUT")).toBe(`buckets:32:${inc}:born`);
    expect(w.envRow().dir_incarnation).toBe(inc);
    expect(w.lines.filter((l) => l.includes("post-deploy verification"))).toEqual([]);
  });

  it('directory.layout: "global" keeps the old default: no layout, no sentinel, nothing pending', async () => {
    const w = world();
    await w.run(repo({ directory: { layout: "global" } }), { prebuilt: withKinds(1) });
    expect(w.envRow()).toMatchObject({ dir_layout: null, dir_incarnation: null, dir_born: 0, dir_pending_default: 0 });
    expect(sentinels(w)).toEqual([]);
    expect(w.lastUpload().some((b) => b.name.startsWith("EMBER_DIR"))).toBe(false);
  });

  it("a bundle without bucket support starts global with dir_pending_default (never half bucketed); later deploys print the pending migration", async () => {
    const w = world();
    const project = repo();
    await w.run(project, { prebuilt: withKinds(null) });
    expect(w.envRow()).toMatchObject({ dir_layout: null, dir_buckets: null, dir_incarnation: null, dir_born: 0, dir_pending_default: 1 });
    expect(sentinels(w)).toEqual([]);
    expect(w.lastUpload().some((b) => b.name.startsWith("EMBER_DIR"))).toBe(false);
    expect(w.lines.some((l) => /no bucket support, so the new environment starts on the global layout/.test(l))).toBe(true);
    w.lines.length = 0;
    await w.run(project, { prebuilt: withKinds(1) });
    // An existing environment: never bucketed by a deploy (W7), only told.
    expect(w.envRow()).toMatchObject({ dir_layout: null, dir_pending_default: 1 });
    expect(w.lines.some((l) => l.includes("pending migration: run `ember shards directory migrate --env prod --yes` (this environment was created global"))).toBe(true);
  });

  it("deploy({ registry: false }) creates a global environment (X-m7): no layout secret", async () => {
    const w = world();
    await w.run(repo(), { prebuilt: withKinds(1), registry: false });
    expect(w.lastUpload().some((b) => b.name.startsWith("EMBER_DIR"))).toBe(false);
    expect(w.statements()).toEqual([]);
  });

  it("N above 32 needs directory.paidPlan (W18); with it, the new environment is born with that N", async () => {
    const w = world();
    await expect(w.run(repo({ directory: { buckets: 64 } }), { prebuilt: withKinds(1) })).rejects.toThrow(/directory.buckets = 64 needs a Paid Workers plan/);
    expect(w.cf.calls.some((c) => c.metadata)).toBe(false);
    const p = world();
    await p.run(repo({ directory: { buckets: 64, paidPlan: true } }), { prebuilt: withKinds(1) });
    expect(p.envRow()).toMatchObject({ dir_layout: "buckets", dir_buckets: 64, dir_born: 1 });
    expect(secretOf(p, "EMBER_DIR_LAYOUT")).toMatch(/^buckets:64:i[0-9a-f]{20}:born$/);
  });

  it("a first upload that failed: the next deploy resets the stale reservation (W4) and is born again, with what it uploads recorded", async () => {
    const w = world();
    const project = repo();
    w.hooks.push((path, init) => {
      if (path === `/client/v4/accounts/acc/workers/scripts/${W}` && init?.method === "PUT") throw new Error("upload failed");
    });
    await expect(w.run(project, { prebuilt: withKinds(1) })).rejects.toThrow(/upload failed/);
    const lost = String(w.envRow().dir_incarnation);
    w.hooks.length = 0;
    await w.run(project, { prebuilt: withKinds(1) });
    const row = w.envRow();
    expect(row).toMatchObject({ dir_layout: "buckets", dir_born: 1 });
    expect(row.dir_incarnation).not.toBe(lost);
    expect(secretOf(w, "EMBER_DIR_LAYOUT")).toBe(`buckets:32:${String(row.dir_incarnation)}:born`);
    // Not a deleted Worker: the note says what happened (review A on #390, N5).
    expect(w.lines.some((l) => l.includes("a previous first deploy of ember-chat-prod reserved its layout but never uploaded"))).toBe(true);
    expect(w.lines.some((l) => l.includes("deleted outside this CLI"))).toBe(false);
  });

  it("a failed first upload whose next deploy goes global: the W4 reset drops the attempt's sentinels, never a half-bucketed global environment (review A on #390, A-m3)", async () => {
    const w = world();
    w.hooks.push((path, init) => {
      if (path === `/client/v4/accounts/acc/workers/scripts/${W}` && init?.method === "PUT") throw new Error("upload failed");
    });
    const project = repo();
    await expect(w.run(project, { prebuilt: withKinds(1) })).rejects.toThrow(/upload failed/);
    expect(sentinels(w)).toHaveLength(2);
    w.hooks.length = 0;
    project.config.directory = { layout: "global" };
    await w.run(project, { prebuilt: withKinds(1) });
    expect(w.envRow()).toMatchObject({ dir_layout: null, dir_incarnation: null, dir_born: 0 });
    expect(sentinels(w)).toEqual([]);
    expect(w.lastUpload().some((b) => b.name.startsWith("EMBER_DIR"))).toBe(false);
    // The same with a bundle without bucket support (`dir_pending_default`).
    const p = world();
    p.hooks.push((path, init) => {
      if (path === `/client/v4/accounts/acc/workers/scripts/${W}` && init?.method === "PUT") throw new Error("upload failed");
    });
    const again = repo();
    await expect(p.run(again, { prebuilt: withKinds(1) })).rejects.toThrow(/upload failed/);
    p.hooks.length = 0;
    await p.run(again, { prebuilt: withKinds(null) });
    expect(p.envRow()).toMatchObject({ dir_layout: null, dir_pending_default: 1 });
    expect(sentinels(p)).toEqual([]);
  });

  /** A D1 statement this deploy sends (the fake account's query endpoint), by its SQL. */
  const sends = (path: string, init: RequestInit | undefined, re: RegExp) => /\/d1\/database\/[^/]+\/query$/.test(path) && re.test(String((JSON.parse(String(init?.body ?? "{}")) as { sql?: string }).sql ?? ""));
  /**
   * What an older CLI's `--kind <k>` whole-catalog command meets (§9.4): the D1 rows of the kind, one of them a name the
   * runtime's `isValidShardName` refuses (stand-in grammar, as in `directory-migrate.test.ts`), so it fails closed.
   */
  const olderCliRefuses = (w: ReturnType<typeof world>, kind: string) => sentinels(w).filter((s) => s.startsWith(`${kind}:`)).some((s) => !/^[a-z][a-z0-9_]*:[^\s]+$/.test(s));

  it("a deploy that died between the reservation and the sentinels (Gitar on #390): the retry inserts them before its upload, and an older CLI refuses", async () => {
    const w = world();
    const project = repo();
    w.hooks.push((path, init) => {
      if (sends(path, init, /^INSERT INTO shards .*ON CONFLICT/)) throw new Error("killed before the sentinels");
    });
    await expect(w.run(project, { prebuilt: withKinds(1) })).rejects.toThrow(/killed before the sentinels/);
    // Reserved, born, nothing uploaded, no sentinel: an older CLI would see an empty catalog and not refuse.
    expect(w.envRow()).toMatchObject({ dir_layout: "buckets", dir_born: 1 });
    expect(w.cf.calls.some((c) => c.metadata)).toBe(false);
    expect(sentinels(w)).toEqual([]);
    w.hooks.length = 0;
    let uploadedWith: string[] | null = null;
    w.hooks.push((path, init) => {
      if (path === `/client/v4/accounts/acc/workers/scripts/${W}` && init?.method === "PUT") uploadedWith ??= sentinels(w);
    });
    await w.run(project, { prebuilt: withKinds(1) });
    const expected = ["org:_ember catalog moved, upgrade the ember CLI", "team:_ember catalog moved, upgrade the ember CLI"];
    // In D1 before the first upload, not after it.
    expect(uploadedWith).toEqual(expected);
    expect(sentinels(w)).toEqual(expected);
    expect(olderCliRefuses(w, "org") && olderCliRefuses(w, "team")).toBe(true);
    expect(secretOf(w, "EMBER_DIR_LAYOUT")).toBe(`buckets:32:${String(w.envRow().dir_incarnation)}:born`);
  });

  it("a deploy that adopts a concurrent deploy's reservation, that deploy dead before its sentinels: the adopter inserts them", async () => {
    const w = world();
    w.hooks.push((path, init) => {
      // The other deploy's compare-and-set lands first, and it dies there (no sentinel of its own).
      if (sends(path, init, /^UPDATE environments SET dir_layout = 'buckets'/)) {
        w.sql("UPDATE environments SET dir_layout = 'buckets', dir_buckets = 32, dir_incarnation = 'i-other', dir_born = 1, dir_pending_default = 0 WHERE project = 'chat' AND env = 'prod' AND dir_incarnation IS NULL");
      }
    });
    await w.run(repo(), { prebuilt: withKinds(1) });
    expect(w.envRow()).toMatchObject({ dir_layout: "buckets", dir_incarnation: "i-other", dir_born: 1 });
    expect(w.lines.some((l) => l.includes("reserved by a concurrent deploy"))).toBe(true);
    expect(secretOf(w, "EMBER_DIR_LAYOUT")).toBe("buckets:32:i-other:born");
    expect(sentinels(w)).toEqual(["org:_ember catalog moved, upgrade the ember CLI", "team:_ember catalog moved, upgrade the ember CLI"]);
    expect(olderCliRefuses(w, "org") && olderCliRefuses(w, "team")).toBe(true);
  });

  it("an adopter that reads the concurrent reservation before its born step (the W4 reset lost to it): it inserts the sentinels too", async () => {
    const w = world();
    let planted = false;
    w.hooks.push((path, init) => {
      // A stale registry (a first deploy that died before its upload), there as the W4 check reads it: the reset runs.
      if (!planted && sends(path, init, /^SELECT 1 AS x FROM environments WHERE project = \? AND env = \? AND \(dir_layout IS NOT NULL/)) {
        planted = true;
        w.sql("UPDATE environments SET dir_layout = 'buckets', dir_buckets = 32, dir_incarnation = 'i-dead', dir_born = 1, instance_id = 'dead' WHERE project = 'chat' AND env = 'prod'");
      }
      // The other deploy resets and reserves first (another instance, its own layout), then dies before its sentinels:
      // this deploy's reset finds another instance and adopts the row as it is, already born.
      if (sends(path, init, /^UPDATE environments SET dir_layout = NULL/)) {
        w.sql("UPDATE environments SET dir_layout = 'buckets', dir_buckets = 32, dir_incarnation = 'i-other', dir_born = 1, instance_id = 'other' WHERE project = 'chat' AND env = 'prod'");
      }
    });
    await w.run(repo(), { prebuilt: withKinds(1) });
    expect(planted).toBe(true);
    expect(w.lines.some((l) => l.includes("its directory state was reset"))).toBe(true);
    expect(w.envRow()).toMatchObject({ dir_incarnation: "i-other", instance_id: "other" });
    expect(secretOf(w, "EMBER_DIR_LAYOUT")).toBe("buckets:32:i-other:born");
    expect(olderCliRefuses(w, "org") && olderCliRefuses(w, "team")).toBe(true);
  });

  it("a recorded dir_layout no CLI writes ('global', hand-edited) on a Worker that does not exist: the W4 reset clears it and the deploy is born (Mira on #390)", async () => {
    const w = world();
    let planted = false;
    w.hooks.push((path, init) => {
      if (!planted && sends(path, init, /^SELECT 1 AS x FROM environments WHERE project = \? AND env = \? AND \(dir_layout IS NOT NULL/)) {
        planted = true;
        w.sql("UPDATE environments SET dir_layout = 'global' WHERE project = 'chat' AND env = 'prod'");
      }
    });
    await w.run(repo(), { prebuilt: withKinds(1) });
    expect(planted).toBe(true);
    const row = w.envRow();
    expect(row).toMatchObject({ dir_layout: "buckets", dir_born: 1 });
    expect(secretOf(w, "EMBER_DIR_LAYOUT")).toBe(`buckets:32:${String(row.dir_incarnation)}:born`);
  });

  it("a reservation that misses on a directory state no CLI writes fails closed, naming it, never 're-run' (Mira on #390): nothing uploaded", async () => {
    for (const value of ["global", "buckets-v2"]) {
      const w = world();
      w.hooks.push((path, init) => {
        // Written between the W4 step and the compare-and-set (a hand edit, or a writer this CLI does not know).
        if (sends(path, init, /^UPDATE environments SET dir_layout = 'buckets'/)) w.sql("UPDATE environments SET dir_layout = ? WHERE project = 'chat' AND env = 'prod'", value);
      });
      const err = await w.run(repo(), { prebuilt: withKinds(1) }).then(() => null, (e: Error) => e);
      expect(err?.message).toContain(`the registry holds a directory state no ember CLI writes (dir_layout = ${JSON.stringify(value)}, dir_incarnation = null, dir_born = 0); nothing was uploaded, and a re-run would stop here again. Inspect it with \`ember shards directory status --env prod\``);
      expect(err?.message).not.toContain("re-run the deploy");
      expect(w.cf.calls.some((c) => c.metadata)).toBe(false);
      expect(sentinels(w)).toEqual([]);
    }
  });

  it("a reservation that misses because a directory operation took the lock meanwhile: the lock's own (retryable) refusal, nothing uploaded", async () => {
    const w = world();
    w.hooks.push((path, init) => {
      if (sends(path, init, /^UPDATE environments SET dir_layout = 'buckets'/)) w.sql("UPDATE environments SET dir_op = 'migrate:other' WHERE project = 'chat' AND env = 'prod'");
    });
    await expect(w.run(repo(), { prebuilt: withKinds(1) })).rejects.toThrow(/migrate holds the directory lock/);
    expect(w.cf.calls.some((c) => c.metadata)).toBe(false);
  });

  it("after a migrate rollback, the Worker deleted: the next deploy resets the leftovers (W4) and is born", async () => {
    const w = world();
    const project = repo({ directory: { layout: "global" } });
    await w.run(project, { prebuilt: withKinds(1) });
    // What `migrate --abort` leaves (directory-migrate.ts:470): the layout columns NULL, the aborted record kept.
    w.sql("UPDATE environments SET dir_layout = NULL, dir_buckets = NULL, dir_incarnation = NULL, root_do_id = NULL, dir_loss_since = 0, dir_loss_acked = 0, dir_migrate = ? WHERE project = 'chat' AND env = 'prod'", JSON.stringify({ n: 32, incarnation: "i-aborted", step: "aborted", abortStep: 3 }));
    w.cf.workers.delete(W);
    for (const k of [...w.cf.nsIds.keys()]) if (k.startsWith(`${W}/`)) w.cf.nsIds.delete(k);
    project.config.directory = {};
    await w.run(project, { prebuilt: withKinds(1) });
    const row = w.envRow();
    expect(row).toMatchObject({ dir_layout: "buckets", dir_born: 1, dir_migrate: null });
    expect(row.dir_incarnation).not.toBe("i-aborted");
    expect(secretOf(w, "EMBER_DIR_LAYOUT")).toBe(`buckets:32:${String(row.dir_incarnation)}:born`);
    expect(sentinels(w)).toEqual(["org:_ember catalog moved, upgrade the ember CLI", "team:_ember catalog moved, upgrade the ember CLI"]);
  });

  it("every deploy to a bucketed environment re-inserts the schema's sentinels: a kind added since birth has its own before the upload that ships it; nothing is written twice", async () => {
    const w = world();
    const project = repo();
    await w.run(project, { prebuilt: withKinds(1) });
    const chan = { ...withKinds(1), schema: { tables: {}, shards: { org: {}, team: {}, chan: {} } } as unknown as NonNullable<NonNullable<DeployOptions["prebuilt"]>["schema"]> };
    await w.run(project, { prebuilt: chan });
    expect(sentinels(w)).toEqual(["chan:_ember catalog moved, upgrade the ember CLI", "org:_ember catalog moved, upgrade the ember CLI", "team:_ember catalog moved, upgrade the ember CLI"]);
    expect(olderCliRefuses(w, "chan")).toBe(true);
    expect(w.sql("SELECT COUNT(*) AS n FROM shards WHERE project = 'chat' AND env = 'prod'")[0]!.n).toBe(3);
    // A migrated environment (born 0, the registry's `buckets` written only after `start`): the same rule, so a kind
    // added since the migration has its sentinel before the upload too, besides `migrate`'s step 3 and the root's.
    const m = await deployed();
    m.bucketed();
    await m.run(m.project, { prebuilt: withKinds(1) });
    expect(sentinels(m)).toEqual(["org:_ember catalog moved, upgrade the ember CLI", "team:_ember catalog moved, upgrade the ember CLI"]);
    // A global environment: never (nothing has diverged from D1).
    const g = await deployed();
    await g.run(g.project, { prebuilt: withKinds(1) });
    expect(sentinels(g)).toEqual([]);
  });

  it("previews (X-m2): environments.preview.directory, else the deployed preview environment's layout and N, else the top-level directory, else the default", async () => {
    const { deployDirectory } = await import("../src/deploy/directory.ts");
    const w = world();
    // The registry: a `preview` environment created before slice 8 (global) and one bucketed with N = 64.
    await w.run(repo(), { prebuilt: withKinds(1) });
    const exec = w.exec;
    const envs = { prod: {}, preview: {} };
    const at = (layout: string | null, n: number | null) => {
      w.sql("DELETE FROM environments WHERE project = 'chat' AND env = 'preview'");
      if (layout !== "absent") w.sql("INSERT INTO environments (project, env, worker, created_at, updated_at, dir_layout, dir_buckets) VALUES ('chat', 'preview', 'ember-chat-preview', 1, 1, ?, ?)", layout, n);
    };
    at(null, null);
    expect((await deployDirectory(repo({ environments: envs }), "preview-feat", exec)).layout).toBe("global");
    // A global base drops the top-level N: never `global` with buckets (Mira on #390).
    expect(await deployDirectory(repo({ environments: envs, directory: { buckets: 64, paidPlan: true } }), "preview-feat", exec)).toEqual({ layout: "global", paidPlan: true });
    at("buckets", 64);
    expect(await deployDirectory(repo({ environments: envs }), "preview-feat", exec)).toMatchObject({ layout: "buckets", buckets: 64 });
    // environments.preview.directory wins over the registry.
    at(null, null);
    expect((await deployDirectory(repo({ environments: { prod: {}, preview: { directory: { layout: "buckets" } } } }), "preview-feat", exec)).layout).toBe("buckets");
    // No deployed preview environment: the top-level directory, else unset (the new-environment default).
    at("absent", null);
    expect((await deployDirectory(repo({ environments: envs, directory: { layout: "global" } }), "preview-feat", exec)).layout).toBe("global");
    expect((await deployDirectory(repo({ environments: envs }), "preview-feat", exec)).layout).toBeUndefined();
    // A declared environment is not a derived preview: its own resolution.
    at(null, null);
    expect((await deployDirectory(repo({ environments: envs }), "prod", exec)).layout).toBeUndefined();
  });

  it("the migrate recommendation: a global environment whose registry lists 1M shards gets one line; 999,999 none (output only)", async () => {
    const w = await deployed();
    const fill = (k: number) =>
      w.sql(`INSERT INTO shards (project, env, shard, kind, key, reported_at) WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < ${k - 1}) SELECT 'chat', 'prod', 'org:' || i, 'org', CAST(i AS TEXT), 0 FROM c`);
    fill(999_999);
    await w.run(w.project);
    expect(w.lines.filter((l) => l.includes("recommendation:"))).toEqual([]);
    w.sql("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES ('chat', 'prod', 'org:last', 'org', 'last', 0)");
    w.lines.length = 0;
    await w.run(w.project);
    expect(w.lines.filter((l) => l.includes("recommendation:"))).toEqual(["  recommendation: this environment's registry lists 1M shards or more on the global layout; plan `ember shards directory migrate --env prod --yes` (a short registration pause, docs/design/catalog.md §9.1)"]);
    expect(w.envRow().dir_layout).toBeNull();
  });
});

// #582: `wrangler secret put <NAME> --name ember-chat-prod` before the first deploy makes a Worker with the secret alone.
describe("a Worker that Ember was never deployed to", () => {
  /** That Worker, its one version serving, with `bindings` beside the secret. */
  const bare = (w: ReturnType<typeof world>, bindings: unknown[] = []) => {
    w.cf.workers.add(W);
    w.cf.secretsOf(W).set("STRIPE_KEY", "sk");
    w.cf.deployNow(W, [{ version_id: w.cf.addVersion(W, [{ type: "secret_text", name: "STRIPE_KEY", text: "sk" }, ...bindings]), percentage: 100 }]);
  };
  const said = (w: ReturnType<typeof world>) => w.lines.filter((l) => l.includes(`${W} exists`));
  /** `answer`, for the paths that match, in place of the account's. */
  const instead = (w: ReturnType<typeof world>, path: RegExp, answer: (path: string) => Response) =>
    ((input: string | URL | Request, init?: RequestInit) => (path.test(String(input)) ? Promise.resolve(answer(String(input))) : w.fetchImpl(input, init))) as typeof fetch;

  it("starts as a new environment, bucketed, keeps its secret, and says so; the next deploy goes on from there", async () => {
    const w = world();
    const project = repo();
    bare(w);
    expect((await w.run(project)).plan.strategy).toBe("create");
    const layout = `buckets:32:${String(w.envRow().dir_incarnation)}:born`;
    expect(w.envRow()).toMatchObject({ dir_layout: "buckets", dir_born: 1 });
    expect(w.lastUpload().find((b) => b.name === "EMBER_DIR_LAYOUT")?.text).toBe(layout);
    expect(w.cf.secretsOf(W).get("STRIPE_KEY")).toBe("sk");
    expect(w.cf.calls.findLast((c) => c.metadata)!.metadata.keep_bindings).toContain("secret_text");
    expect(said(w)).toEqual([`  ${W} exists, without Ember on it: a new environment, which keeps its secret STRIPE_KEY`]);
    w.lines.length = 0;
    await w.run(project);
    expect([w.lastUpload().find((b) => b.name === "EMBER_DIR_LAYOUT")?.text, said(w)]).toEqual([layout, []]);
  });

  it("whose first upload failed: the next deploy starts it bucketed all the same", async () => {
    const w = world();
    const project = repo();
    bare(w);
    const failing = instead(w, new RegExp(`/workers/scripts/${W}$`), () => new Response(JSON.stringify({ success: false, errors: [{ code: 10021, message: "no" }], result: null }), { status: 400 }));
    await expect(w.run(project, { fetch: failing })).rejects.toThrow();
    await w.run(project);
    expect(w.envRow()).toMatchObject({ dir_layout: "buckets", dir_born: 1 });
    expect(w.lastUpload().find((b) => b.name === "EMBER_DIR_LAYOUT")?.text).toBe(`buckets:32:${String(w.envRow().dir_incarnation)}:born`);
  });

  /** An environment on the global layout, whose Worker serves a version with the secret alone (a rollback to before Ember). */
  const old = async (forget: Array<"deployments" | "shards" | "namespaces" | "version">) => {
    const w = world();
    const project = repo({ directory: { layout: "global" } });
    await w.run(project, { prebuilt: bundle(null) });
    if (!forget.includes("shards")) w.sql("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES ('chat', 'prod', 'org:a', 'org', 'a', 1)");
    if (forget.includes("deployments")) w.sql("DELETE FROM deployments");
    if (forget.includes("version")) bare(w);
    // What the deploy itself recorded of the Worker's namespace is gone too: an account registry made again.
    if (forget.includes("shards")) w.sql("UPDATE environments SET shard_ns_id = NULL, instance_id = NULL");
    for (const n of ["EMBER_INSTANCE_ID", "EMBER_DIR_LAYOUT"]) w.cf.secretsOf(W).delete(n);
    w.lines.length = 0;
    const namespaces = (rows: unknown[]) => instead(w, /durable_objects\/namespaces/, () => Response.json({ success: true, errors: [], result: rows }));
    return { w, project: repo({ fingerprint: project.config.fingerprint! }, project.root), namespaces, other: (n: number) => Array.from({ length: n }, (_, i) => ({ id: `x${i}`, script: "other", class: "Shard" })) };
  };
  const ALL = ["deployments", "shards", "namespaces", "version"] as const;
  it.each(ALL)("an old global environment stays one when only its %s tell(s)", async (kept) => {
    const { w, project, namespaces, other } = await old(ALL.filter((x) => x !== kept));
    await w.run(project, kept === "namespaces" ? {} : { fetch: namespaces(other(1)) });
    expect(w.envRow().dir_layout).toBeNull();
    expect(w.lastUpload().some((b) => b.name === "EMBER_DIR_LAYOUT")).toBe(false);
  });

  it("an old one stays one, with a warning, when nothing tells and something could not be read", async () => {
    // (With all of it read, it is a Worker without Ember.)
    const none = await old([...ALL]);
    await none.w.run(none.project, { fetch: none.namespaces(none.other(1)) });
    expect(none.w.envRow().dir_layout).toBe("buckets");
    const cut = await old([...ALL]);
    await cut.w.run(cut.project, { fetch: cut.namespaces(cut.other(1000)) });
    const unread = await old([...ALL]);
    const active = unread.w.cf.deployments.get(W)!.versions[0]!.version_id;
    const f = unread.namespaces(unread.other(1));
    await unread.w.run(unread.project, { fetch: ((input: string | URL | Request, init?: RequestInit) => (String(input).endsWith(`/versions/${active}`) ? Promise.resolve(new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null }), { status: 403 })) : f(input, init))) as typeof fetch });
    for (const [{ w }, why] of [[cut, "longer than one answer"], [unread, "Authentication error"]] as const) {
      expect(w.envRow().dir_layout).toBeNull();
      expect(said(w)).toEqual([expect.stringContaining(why)]);
      expect(said(w)[0]).toContain("ember shards directory migrate --env prod --yes");
    }
  });

  // Taken for empty ones, a deploy of an old environment made new secrets over its own: every session and link ended.
  it.each([
    ["the secrets", /\/secrets$/],
    ["the namespaces", /durable_objects\/namespaces/],
    ["the deployments", /\/deployments$/],
    ["the registry's rows", /\/d1\/database\/[^/]+\/query/],
    ["the databases", /\/d1\/database\?/],
  ])("an answer that went well without its list ends the deploy: %s", async (_, path) => {
    const w = world();
    const project = repo();
    await w.run(project);
    const before = new Map(w.cf.secretsOf(W));
    expect([...before.keys()]).toContain("EMBER_TOKEN_SECRET");
    const said = path.source.includes("query") ? [{ success: true }] : undefined;
    for (const result of [said, null]) {
      const from = w.cf.calls.length;
      const none = instead(w, path, () => Response.json({ success: true, errors: [], ...(result === undefined ? {} : { result }) }));
      const fetch = ((input: string | URL | Request, init?: RequestInit) => (path.source.includes("query") || (init?.method ?? "GET") === "GET" ? none : w.fetchImpl)(input, init)) as typeof globalThis.fetch;
      await expect(w.run(project, { fetch })).rejects.toThrow(/without the list it was asked for\. .*Run the same command again/);
      expect(w.cf.calls.slice(from).filter((c) => c.method !== "GET" && !c.path.includes("/d1/"))).toEqual([]);
    }
    await w.run(project);
    expect(new Map(w.cf.secretsOf(W))).toEqual(before);
  });

  it("an unreadable registry or namespace list ends the deploy: nothing is uploaded", async () => {
    for (const path of [/durable_objects\/namespaces/, /\/d1\/database\/[^/]+\/query/]) {
      const { w, project } = await old([...ALL]);
      const uploads = w.cf.calls.filter((c) => c.metadata).length;
      await expect(w.run(project, { fetch: instead(w, path, () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "no" }], result: null }), { status: 403 })) })).rejects.toThrow();
      expect(w.cf.calls.filter((c) => c.metadata).length).toBe(uploads);
    }
  });
});
