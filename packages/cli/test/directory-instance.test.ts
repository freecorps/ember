// #218 slice 4b3 (docs/design/catalog.md §7.3, §4.1, §4.3, §12 "Registry and recreation"): `EMBER_INSTANCE_ID`
// reserved by compare-and-set and delivered with an upload, the `Shard` namespace id it went to, the recreation check
// (unknown ⇒ skip; a candidate corroborated by the namespace id), strategy `create` over a stale registry (W4),
// `ember destroy`'s registry step after the Worker's deletion, `prune --previous-instance` (audit_log) and
// `reregister --secrets-only`. Against the fake Cloudflare account (versions, deployments, per-creation namespace ids,
// each version's secrets as `keep_bindings` leaves them) and its node:sqlite D1, whose clock is the test's; every
// destructive path also crashes between its steps and resumes.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { registryShards, runtimeCatalog } from "../src/catalog.ts";
import { projectFrom, validateConfig, type Project } from "../src/config.ts";
import { deploy, fetchCurrentState, type DeployOptions } from "../src/deploy/index.ts";
import { RecreationError, versionDirectoryReader, type VersionDirectory } from "../src/deploy/directory.ts";
import { DeployLease } from "../src/deploy-lease.ts";
import { destroy } from "../src/destroy.ts";
import { checkInstance, confirmRecreation, forgetEnvironment, instanceHash, pruneCommand, reserveInstance, secretsOnlyCommand, type LiveWorker, type PruneDeps, type SecretsOnlyDeps } from "../src/directory-instance.ts";
import { SENTINEL_KEY } from "../src/directory-migrate.ts";
import { DirectoryLock, readDirectoryEnv, type RegistryExec } from "../src/directory-registry.ts";
import { directoryStatus } from "../src/directory.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `directory-instance-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function repo(): Project {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} } });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config, null, 2));
  return projectFrom(dir, config);
}

const CODE = "export default { fetch() { return new Response('ok') } }";
const bundle: NonNullable<DeployOptions["prebuilt"]> = {
  build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null, directoryProtocol: null },
  hasCrons: false,
  schemaVersion: "a".repeat(64),
};
const W = "ember-chat-prod";
const BASE = `https://${W}.acme.workers.dev`;
const T0 = 1_800_000_000_000;
type Migration = { layout: string; root: string; maxRowid: number | null; dirDoId?: string } | 404 | 503;

/**
 * The fake account plus the Worker's admin API: `capabilities` answers per pinned version from the secrets that
 * version holds (no `directory` for a version in `noDirectory`, 503 for one in `down`), and `GET /shards/migration`
 * answers `migration` (404, 503, or the data flags).
 */
function world() {
  const clock = { ms: T0 };
  const cf = fakeAccount({ namespaces: true, versions: true, d1Now: () => clock.ms });
  const rt = {
    noDirectory: new Set<string>(),
    down: new Set<string>(),
    migration: { layout: "global", root: "none", maxRowid: 0 } as Migration,
    /** The live Worker's catalog (`GET /api/_ember/shards?kinds=all`), or 503. */
    liveShards: [] as string[] | 503,
    caps: [] as string[],
  };
  /** Called on every request before it is answered (a hook can fail a step: a crash between steps). */
  const hooks: Array<(path: string, init?: RequestInit) => void> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    for (const h of hooks) h(url.pathname, init);
    if (url.origin !== BASE) return cf.fetchImpl(input, init);
    if (url.pathname === "/api/_ember/shards/migration") {
      const m = rt.migration;
      if (m === 404) return Response.json({ ok: false, error: { code: "not_found", message: "no route" } }, { status: 404 });
      if (m === 503) return Response.json({ ok: false, error: { code: "unavailable", message: "global:main could not be read" } }, { status: 503 });
      return Response.json({ ok: true, n: null, incarnation: null, dirDoId: null, ...m });
    }
    if (url.pathname === "/api/_ember/shards" && url.searchParams.get("kinds") === "all") {
      if (rt.liveShards === 503) return Response.json({ ok: false, error: { code: "unavailable", message: "a bucket could not be read" } }, { status: 503 });
      return Response.json({ ok: true, shards: rt.liveShards.map((shard) => ({ shard })), next: null });
    }
    // Unpinned (the CLI's feature check): the runtime's features.
    if (url.pathname === "/api/_ember/capabilities" && !new Headers(init?.headers).has("cloudflare-workers-version-overrides")) {
      return Response.json({ ok: true, level: 28, features: ["capabilities-directory", "shards-kinds-all"] });
    }
    const pin = /^ember-chat-prod="([^"]+)"$/.exec(new Headers(init?.headers).get("cloudflare-workers-version-overrides") ?? "")?.[1];
    if (!pin || !cf.versionsOf.get(W)?.has(pin)) return new Response("{}", { status: 503 });
    rt.caps.push(pin);
    if (rt.down.has(pin)) return new Response("{}", { status: 503 });
    if (rt.noDirectory.has(pin)) return Response.json({ ok: true, level: 22, features: [], version: pin });
    const id = cf.versionSecrets.get(pin)?.get("EMBER_INSTANCE_ID");
    const directory: VersionDirectory = { layout: "global", n: null, protocol: null, gen: 0, born: false, instance: id ? instanceHash(id) : null };
    return Response.json({ ok: true, level: 28, features: ["capabilities-directory"], version: pin, directory });
  }) as typeof fetch;
  const db = () => [...cf.dbs.values()][0]!.db;
  const sql = (q: string, ...p: Array<string | number | null>) => db().prepare(q).all(...p) as Array<Record<string, unknown>>;
  const exec: RegistryExec = async (q, ...p) => sql(q, ...(p as Array<string | number | null>));
  const lines: string[] = [];
  const project = repo();
  const run = (extra: Partial<DeployOptions> = {}) =>
    deploy(project, { env: "prod", token: "t", accountId: "acc", fetch: fetchImpl, sleep: async () => {}, adminToken: "admin", prebuilt: bundle, log: (l) => lines.push(l), ...extra });
  const envRow = () => sql("SELECT * FROM environments WHERE project = 'chat' AND env = 'prod'")[0]!;
  /** The registry's directory and instance columns (what the recreation check may change). */
  const dirCols = () => Object.fromEntries(Object.entries(envRow()).filter(([k]) => /^(dir_|instance_|root_do_id|shard_ns_id|worker_created_at)/.test(k)));
  const uploads = () => cf.calls.filter((c) => c.metadata && c.path.startsWith(`/workers/scripts/${W}`)).length;
  const lastSecrets = () =>
    Object.fromEntries((cf.calls.findLast((c) => c.metadata)!.metadata.bindings as Array<{ type: string; name: string; text?: string }>).filter((b) => b.type === "secret_text").map((b) => [b.name, b.text]));
  const shardNs = () => cf.nsIds.get(`${W}/Shard`) ?? null;
  const active = () => cf.deployments.get(W)!.versions[0]!.version_id;
  /** A shard row the Worker reported at D1 ms `at`. */
  const report = (shard: string, at: number) => sql("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES ('chat', 'prod', ?, ?, ?, ?)", shard, shard.split(":")[0]!, shard.split(":")[1]!, at);
  const sentinel = (kind: string) => sql("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES ('chat', 'prod', ?, ?, ?, 0)", `${kind}:${SENTINEL_KEY}`, kind, SENTINEL_KEY);
  /** Another tool deletes the Worker (the Cloudflare dashboard, wrangler, an older CLI's destroy). */
  const deleteByHand = async () => expect((await cf.client.request("DELETE", `/workers/scripts/${W}?force=true`)).success).toBe(true);
  /** Another tool creates the Worker anew: new namespaces, no secrets, one version at 100%. */
  const recreateByHand = async () => {
    const fd = new FormData();
    fd.set("metadata", new Blob([JSON.stringify({ main_module: "index.js", bindings: [], exports: { Shard: {}, System: {} } })]));
    await cf.client.call("PUT", `/workers/scripts/${W}`, fd);
  };
  /** `wrangler secret delete EMBER_INSTANCE_ID`: a new version of the same code without it, deployed at 100%. */
  const removeSecretByHand = () => {
    cf.secretsOf(W).delete("EMBER_INSTANCE_ID");
    cf.deployNow(W, [{ version_id: cf.addVersion(W, []), percentage: 100 }]);
  };
  const live = async (): Promise<LiveWorker> => {
    const s = await fetchCurrentState(cf.client, W);
    return { exists: s.exists, secrets: s.secrets ?? [], shardNs: s.shardNamespace ?? null, activeVersions: s.activeVersions ?? [] };
  };
  const readVersion = versionDirectoryReader({ worker: W, adminToken: "admin", url: async () => BASE, fetch: fetchImpl });
  const pruneDeps = (extra: Partial<PruneDeps> = {}): PruneDeps => ({
    exec,
    project: "chat",
    env: "prod",
    worker: W,
    live,
    readVersion,
    migration: () => directoryStatus({ url: BASE, adminToken: "admin", fetch: fetchImpl }, { sleep: async () => {} }),
    liveShards: () => runtimeCatalog({ url: BASE, adminToken: "admin", fetch: fetchImpl }),
    actor: async () => "ops@example.com",
    log: (l) => lines.push(l),
    ...extra,
  });
  const secretsOnly = (o: { yes?: boolean } = { yes: true }, extra: Partial<SecretsOnlyDeps> = {}) =>
    secretsOnlyCommand(
      {
        exec,
        project: "chat",
        env: "prod",
        versions: async () => {
          const v = cf.deployments.get(W)?.versions ?? [];
          return { deployed: v.length === 1 && v[0]!.percentage === 100 ? v[0]!.version_id : null, latest: [...(cf.versionsOf.get(W)?.keys() ?? [])].at(-1) ?? null };
        },
        deploySecrets: async ({ holder, bundleHash }) => void (await run({ directory: { holder, bundleHash, secretsOnly: true } })),
        log: (l) => lines.push(l),
        ...extra,
      },
      o,
    );
  return { cf, clock, rt, hooks, fetchImpl, sql, exec, lines, project, run, envRow, dirCols, uploads, lastSecrets, shardNs, active, report, sentinel, deleteByHand, recreateByHand, removeSecretByHand, live, readVersion, pruneDeps, secretsOnly };
}
type World = ReturnType<typeof world>;

/** A world whose Worker was created by this CLI's first deploy (instance reserved, delivered, its namespace recorded). */
async function deployed() {
  const w = world();
  await w.run();
  w.lines.length = 0;
  w.rt.caps.length = 0;
  return w;
}

const RESERVED = "  instance: EMBER_INSTANCE_ID reserved in the registry and sent with this upload";
const UNDELIVERED = "  instance: sending EMBER_INSTANCE_ID from the registry (reserved, not yet on ember-chat-prod)";
const notes = (lines: string[]) => lines.filter((l) => /recreation check|  instance: |warning: (the registry held|ember-chat-prod was recreated|ember-chat-prod has no|a deployed version)/.test(l));

describe("EMBER_INSTANCE_ID: reserved by compare-and-set, delivered with the upload (V6)", () => {
  it("a new Worker: reserved with instance_at = D1's clock, carried by the upload, its Shard namespace recorded after", async () => {
    const w = world();
    await w.run();
    const row = w.envRow();
    expect(typeof row.instance_id).toBe("string");
    expect(row.instance_at).toBe(T0);
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBe(row.instance_id);
    expect(w.cf.secretsOf(W).get("EMBER_INSTANCE_ID")).toBe(row.instance_id);
    expect(row.shard_ns_id).toBe(w.shardNs());
    expect(notes(w.lines)).toEqual([RESERVED]);
    // The next deploy: nothing re-sent (keep_bindings keeps it), nothing written; the check reads the deployed version.
    w.lines.length = 0;
    const cols = w.dirCols();
    const before = w.active();
    await w.run();
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBeUndefined();
    expect(w.cf.versionSecrets.get(w.active())!.get("EMBER_INSTANCE_ID")).toBe(row.instance_id);
    expect(w.dirCols()).toEqual(cols);
    expect(w.rt.caps).toEqual([before]);
    expect(notes(w.lines)).toEqual([]);
  });

  it("a Worker that predates the check: reserved at this CLI's first deploy, instance_at kept at 0 (nothing hidden)", async () => {
    const w = await deployed();
    // As an older CLI left it: no instance in the registry, none on the Worker.
    w.sql("UPDATE environments SET instance_id = NULL, instance_at = 0, shard_ns_id = NULL");
    w.removeSecretByHand();
    w.report("org:old", T0 - 5);
    w.clock.ms += 1000;
    await w.run();
    const row = w.envRow();
    expect(row.instance_at).toBe(0);
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBe(row.instance_id);
    expect(row.shard_ns_id).toBe(w.shardNs());
    expect(notes(w.lines)).toEqual([RESERVED]);
    expect(await registryShards(w.exec, "chat", "prod")).toEqual(["org:old"]);
  });

  it("two concurrent reservations: one value wins and the loser adopts it", async () => {
    const w = await deployed();
    w.sql("UPDATE environments SET instance_id = NULL");
    let other: string | null = null;
    // The other deploy's compare-and-set lands between this one's read and its own.
    const racing: RegistryExec = async (q, ...p) => {
      if (other === null && /SET instance_id = \?/.test(q)) other = await reserveInstance(w.exec, "chat", "prod", { fresh: false });
      return w.exec(q, ...p);
    };
    const mine = await reserveInstance(racing, "chat", "prod", { fresh: false });
    expect(other).not.toBeNull();
    expect(mine).toBe(other);
    expect(w.envRow().instance_id).toBe(other);
  });

  it("a reservation whose answer was lost reads its own value back", async () => {
    const w = await deployed();
    w.sql("UPDATE environments SET instance_id = NULL");
    const lost: RegistryExec = async (q, ...p) => {
      const r = await w.exec(q, ...p);
      return /SET instance_id = \?/.test(q) ? [] : r;
    };
    const id = await reserveInstance(lost, "chat", "prod", { fresh: false });
    expect(w.envRow().instance_id).toBe(id);
  });

  it("a create that fails after the reservation: the next deploy carries the same reserved value (nothing stale)", async () => {
    const w = world();
    let fail = true;
    w.hooks.push((path, init) => {
      if (fail && init?.method === "PUT" && path.endsWith(`/workers/scripts/${W}`)) throw new TypeError("fetch failed");
    });
    await expect(w.run()).rejects.toThrow();
    const reserved = w.envRow().instance_id;
    expect(typeof reserved).toBe("string");
    expect(w.envRow().instance_at).toBe(T0);
    expect(w.cf.workers.has(W)).toBe(false);
    fail = false;
    w.lines.length = 0;
    await w.run();
    expect(notes(w.lines)).toEqual([RESERVED]);
    expect(w.envRow()).toMatchObject({ instance_id: reserved, instance_at: T0, shard_ns_id: w.shardNs() });
    expect(w.cf.secretsOf(W).get("EMBER_INSTANCE_ID")).toBe(reserved);
  });

  it("a version upload that fails after the reservation: the next deploy sends the reserved value (undelivered)", async () => {
    const w = await deployed();
    w.sql("UPDATE environments SET instance_id = NULL, instance_at = 0, shard_ns_id = NULL");
    w.removeSecretByHand();
    let fail = true;
    w.hooks.push((path, init) => {
      if (fail && init?.method === "POST" && path.endsWith(`/workers/scripts/${W}/versions`)) throw new TypeError("fetch failed");
    });
    await expect(w.run()).rejects.toThrow();
    const id = String(w.envRow().instance_id);
    expect(w.envRow().shard_ns_id).toBeNull();
    expect(w.cf.secretsOf(W).has("EMBER_INSTANCE_ID")).toBe(false);
    fail = false;
    w.lines.length = 0;
    await w.run();
    expect(notes(w.lines)).toEqual([UNDELIVERED]);
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBe(id);
    expect(w.envRow()).toMatchObject({ instance_id: id, shard_ns_id: w.shardNs() });
  });

  it("an upload that went up but was never deployed: the namespace is recorded at the next deploy, the one after decides", async () => {
    const w = await deployed();
    w.sql("UPDATE environments SET instance_id = NULL, instance_at = 0, shard_ns_id = NULL");
    w.removeSecretByHand();
    w.cf.failDeployments = 1;
    await expect(w.run()).rejects.toThrow();
    const id = String(w.envRow().instance_id);
    // The upload set the secret on the Worker; the deployed version still lacks it.
    expect(w.cf.secretsOf(W).get("EMBER_INSTANCE_ID")).toBe(id);
    expect(w.envRow().shard_ns_id).toBeNull();
    w.lines.length = 0;
    await w.run();
    expect(notes(w.lines)).toEqual([
      "  note: recreation check unresolved: ember-chat-prod holds EMBER_INSTANCE_ID but its deployed version reports none, and the registry had no Shard namespace yet (recorded now; the next deploy decides)",
    ]);
    expect(w.envRow()).toMatchObject({ instance_id: id, shard_ns_id: w.shardNs() });
    // keep_bindings kept the secret in the version just deployed: the next deploy finds it as the registry says.
    w.lines.length = 0;
    await w.run();
    expect(notes(w.lines)).toEqual([]);
  });
});

describe("the recreation check (§7.3)", () => {
  const unknowns: Array<[string, (w: World) => void | Promise<void>, Partial<DeployOptions>, RegExp]> = [
    // `deploy()` falls back to the EMBER_ADMIN_TOKEN variable only when the option is absent, not undefined.
    ["no admin token", () => {}, { adminToken: undefined } as unknown as Partial<DeployOptions>, /^  note: recreation check skipped: the capabilities of version v\d+ could not be read \(no admin token/],
    ["unreadable capabilities", (w) => void w.rt.down.add(w.active()), {}, /^  note: recreation check skipped: the capabilities of version v\d+ could not be read \(HTTP 503\)$/],
    ["no directory field", (w) => void w.rt.noDirectory.add(w.active()), {}, /^  note: recreation check skipped: version v\d+ does not report capabilities.directory$/],
    [
      "a gradual split whose versions disagree",
      (w) => {
        const a = w.active();
        w.removeSecretByHand();
        w.cf.deployNow(W, [
          { version_id: a, percentage: 50 },
          { version_id: w.active(), percentage: 50 },
        ]);
      },
      {},
      /^  note: recreation check skipped: the versions of a gradual split disagree on the instance$/,
    ],
    [
      "404 on /shards/migration (a candidate on another namespace)",
      async (w) => {
        await w.deleteByHand();
        await w.recreateByHand();
        w.rt.migration = 404;
      },
      {},
      /^  note: recreation check skipped: GET \/api\/_ember\/shards\/migration answered 404$/,
    ],
    [
      "/shards/migration unreadable",
      async (w) => {
        await w.deleteByHand();
        await w.recreateByHand();
        w.rt.migration = 503;
      },
      {},
      /^  note: recreation check skipped: GET \/api\/_ember\/shards\/migration could not be read \(.*unavailable.*\)$/,
    ],
  ];
  for (const [name, arrange, extra, note] of unknowns) {
    it(`an unknown is skipped with a note, never a candidate: ${name} (W3)`, async () => {
      const w = await deployed();
      await arrange(w);
      const cols = w.dirCols();
      const uploads = w.uploads();
      await w.run(extra);
      expect(w.lines.filter((l) => /recreation check/.test(l))).toEqual([expect.stringMatching(note)]);
      expect(w.uploads()).toBe(uploads + 1);
      expect(w.dirCols()).toEqual(cols);
    });
  }

  it("the secret removed by hand (same Shard namespace): an ordinary deploy re-sends it with a warning (D-68)", async () => {
    const w = await deployed();
    const cols = w.dirCols();
    const id = String(w.envRow().instance_id);
    w.removeSecretByHand();
    const uploads = w.uploads();
    await w.run();
    expect(notes(w.lines)).toEqual([
      "  warning: ember-chat-prod has no EMBER_INSTANCE_ID, and its Shard namespace is the registry's (the secret was removed by hand, the Worker was not recreated); this upload re-sends the registry's",
    ]);
    expect(w.uploads()).toBe(uploads + 1);
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBe(id);
    expect(w.cf.versionSecrets.get(w.active())!.get("EMBER_INSTANCE_ID")).toBe(id);
    expect(w.dirCols()).toEqual(cols);
    w.lines.length = 0;
    await w.run();
    expect(notes(w.lines)).toEqual([]);
  });

  it("reregister --secrets-only never uploads another build: a version this CLI did not record is refused, naming ember deploy (D-68)", async () => {
    // A secret removed by hand deploys a version no CLI recorded.
    const w = await deployed();
    w.removeSecretByHand();
    const removed = w.active();
    const uploads = w.uploads();
    await expect(w.secretsOnly()).rejects.toThrow(
      `chat/prod: the deployed version ${removed} was not uploaded by this CLI (another tool's deploy, or a secret changed by hand), so its code cannot be proven to be a recorded build and nothing was uploaded. Run \`ember deploy --env prod\`: it re-sends EMBER_INSTANCE_ID and the directory secrets with your build.`,
    );
    expect(w.uploads()).toBe(uploads);
    expect(w.active()).toBe(removed);
    expect(w.envRow().dir_op).toBeNull();
  });

  it("a hotfix deployed with wrangler deploy is never undone by reregister --secrets-only", async () => {
    const w = await deployed();
    await w.run(); // a version upload this CLI recorded, before the hotfix
    // `wrangler deploy` of other code: a new version, the secrets kept (keep_bindings), nothing recorded.
    const hotfix = w.cf.addVersion(W, [{ type: "plain_text", name: "HOTFIX", text: "1" }]);
    w.cf.deployNow(W, [{ version_id: hotfix, percentage: 100 }]);
    const uploads = w.uploads();
    for (let i = 0; i < 2; i++) await expect(w.secretsOnly()).rejects.toThrow(/was not uploaded by this CLI .*Run `ember deploy --env prod`/);
    expect(w.uploads()).toBe(uploads);
    expect(w.cf.deployments.get(W)!.versions).toEqual([{ version_id: hotfix, percentage: 100 }]);
    // On a version this CLI recorded, it re-sends the registry's values with that same build.
    await w.run();
    w.lines.length = 0;
    await w.secretsOnly();
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBe(w.envRow().instance_id);
    expect(w.lines.at(-1)).toBe("chat/prod: the registry's directory secrets and EMBER_INSTANCE_ID are deployed");
  });

  it("a deployed version without the instance while the Worker keeps the secret (a rollback, another tool): re-sent from the registry", async () => {
    const w = await deployed();
    const id = String(w.envRow().instance_id);
    const late = w.cf.addVersion(W, []);
    w.cf.versionSecrets.set(late, new Map());
    w.cf.deployNow(W, [{ version_id: late, percentage: 100 }]);
    await w.run();
    expect(notes(w.lines)).toEqual([
      "  warning: a deployed version of ember-chat-prod reports another EMBER_INSTANCE_ID than the registry's (a rollback, another tool's deploy, or a value changed by hand); this upload re-sends the registry's",
    ]);
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBe(id);
    expect(w.envRow().instance_id).toBe(id);
  });

  it("a recreated, empty Worker (another namespace, no data): confirmed, the registry reset, a new instance, old rows hidden", async () => {
    const w = await deployed();
    const row = w.envRow();
    w.report("org:dead", T0 + 10);
    w.sentinel("org");
    w.sql("UPDATE environments SET dir_gen = 3, dir_loss_since = 2, dir_loss_acked = 1, root_do_id = 'root-1', dir_gen_map = '{}', worker_created_at = 5");
    await w.deleteByHand();
    await w.recreateByHand();
    w.clock.ms = T0 + 60_000;
    const uploads = w.uploads();
    await w.run();
    expect(w.uploads()).toBe(uploads + 1);
    const after = w.envRow();
    expect(after.instance_id).not.toBe(row.instance_id);
    expect(after).toMatchObject({ instance_at: T0 + 60_000, shard_ns_id: w.shardNs(), dir_gen: 0, dir_loss_since: 0, dir_loss_acked: 0, root_do_id: null, dir_gen_map: null, dir_layout: null, worker_created_at: null, dir_op: null });
    expect(after.shard_ns_id).not.toBe(row.shard_ns_id);
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBe(after.instance_id);
    expect(notes(w.lines)).toEqual([
      "  warning: ember-chat-prod was recreated (a new, empty Worker): the registry's directory state was reset and a new instance reserved; shards the previous Worker reported are hidden from `--all` commands (`ember shards directory prune --previous-instance --env prod --yes` deletes their rows)",
    ]);
    // D1 rows are kept but hidden from readers: only rows reported since the confirmation count (both ms, W2).
    w.report("org:new", T0 + 60_001);
    expect(await registryShards(w.exec, "chat", "prod")).toEqual(["org:new"]);
    expect(w.sql("SELECT COUNT(*) AS n FROM shards")[0]!.n).toBe(3);
  });

  for (const data of [
    { layout: "global", root: "none", maxRowid: 7 },
    { layout: "global", root: "decided", maxRowid: 0 },
    { layout: "buckets", root: "decided", maxRowid: 0 },
  ]) {
    it(`a recreated Worker that holds data (${JSON.stringify(data)}): refused before any upload, nothing written`, async () => {
      const w = await deployed();
      const ns = w.envRow().shard_ns_id;
      await w.deleteByHand();
      await w.recreateByHand();
      w.rt.migration = data;
      const cols = w.dirCols();
      const uploads = w.uploads();
      const err = await w.run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RecreationError);
      expect((err as Error).message).toBe(
        `ember-chat-prod was recreated (its Shard namespace ${w.shardNs()} is not the registry's ${String(ns)}) and the new Worker already holds data. Nothing was uploaded. Run \`ember shards directory prune --previous-instance --env prod --yes\`: it confirms the recreation (resetting the registry's directory state for the new Worker) and deletes the previous instance's registry rows; then deploy again.`,
      );
      expect(w.uploads()).toBe(uploads);
      expect(w.dirCols()).toEqual(cols);
    });
  }

  it("two confirmations race: the compare-and-set on the instance read keeps one, the other adopts it", async () => {
    const w = await deployed();
    const seen = String(w.envRow().instance_id);
    const a = await confirmRecreation(w.exec, "chat", "prod", seen);
    const b = await confirmRecreation(w.exec, "chat", "prod", seen);
    expect(a).not.toBe(seen);
    expect(b).toBe(a);
    expect(w.envRow().instance_id).toBe(a);
  });

  it("checkInstance writes nothing, whatever it finds", async () => {
    const w = await deployed();
    w.report("org:a", T0 + 1);
    const d = (await readDirectoryEnv(w.exec, "chat", "prod"))!;
    const writes: string[] = [];
    const spy: RegistryExec = async (q, ...p) => (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) ? (writes.push(q), []) : w.exec(q, ...p));
    const base = await w.live();
    const kinds: string[] = [];
    for (const live of [base, { ...base, secrets: [] }, { ...base, shardNs: "other" }, { ...base, secrets: [], shardNs: "other" }, { ...base, exists: false }]) {
      const c = await checkInstance({ exec: spy, project: "chat", env: "prod", d, live, readVersion: w.readVersion, migration: async () => ({ layout: "global", n: null, incarnation: null, root: "none", dirDoId: null, maxRowid: 0 }) });
      kinds.push(c.kind);
    }
    expect(kinds).toEqual(["ok", "removed", "ok", "recreated", "stale"]);
    expect(writes).toEqual([]);
  });
});

describe("strategy create over a stale registry (W4)", () => {
  it("a Worker deleted outside this CLI: the next deploy creates it, resets the registry and reserves a fresh instance", async () => {
    const w = await deployed();
    const row = w.envRow();
    w.report("org:dead", T0 + 5);
    w.sql("UPDATE environments SET dir_gen = 2, root_do_id = 'root-1'");
    await w.deleteByHand();
    w.clock.ms = T0 + 120_000;
    const r = await w.run();
    expect(r.plan.strategy).toBe("create");
    const after = w.envRow();
    expect(after.instance_id).not.toBe(row.instance_id);
    expect(after).toMatchObject({ instance_at: T0 + 120_000, dir_gen: 0, root_do_id: null, shard_ns_id: w.shardNs() });
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBe(after.instance_id);
    expect(notes(w.lines)).toEqual([
      "  warning: the registry held the state of a previous ember-chat-prod (deleted outside this CLI, or by an older one): its directory state was reset and a new instance reserved; shards it reported are hidden from `--all` commands (`ember shards directory prune --previous-instance --env prod --yes` deletes their rows)",
    ]);
    expect(await registryShards(w.exec, "chat", "prod")).toEqual([]);
  });

  it("an older CLI's destroy (rows kept, no instance): the same confirmed recreation", async () => {
    const w = await deployed();
    w.sql("UPDATE environments SET instance_id = NULL, instance_at = 0, shard_ns_id = NULL");
    w.report("org:dead", T0 + 5);
    await w.deleteByHand();
    w.clock.ms = T0 + 1000;
    await w.run();
    expect(notes(w.lines)).toEqual([expect.stringMatching(/^  warning: the registry held the state of a previous ember-chat-prod/)]);
    expect(w.envRow().instance_at).toBe(T0 + 1000);
    expect(await registryShards(w.exec, "chat", "prod")).toEqual([]);
  });

  it("a Worker deleted before it left any state but its namespace: still a confirmed recreation (a namespace is state)", async () => {
    const w = await deployed();
    const row = w.envRow();
    await w.deleteByHand();
    w.clock.ms = T0 + 1000;
    await w.run();
    expect(notes(w.lines)).toEqual([expect.stringMatching(/^  warning: the registry held the state of a previous ember-chat-prod/)]);
    expect(w.envRow()).toMatchObject({ instance_at: T0 + 1000, shard_ns_id: w.shardNs() });
    expect(w.envRow().instance_id).not.toBe(row.instance_id);
  });
});

describe("ember destroy: the registry's catalog after the Worker (§7.3)", () => {
  const opts = (w: World) => ({ env: "prod", yes: true, token: "t", accountId: "acc", fetch: w.fetchImpl, sleep: async () => {}, log: (l: string) => w.lines.push(l) });
  const seed = (w: World) => {
    w.report("org:a", T0 + 1);
    w.report("org:b", T0 + 2);
    w.sentinel("org");
    w.sql("INSERT INTO shard_buckets (project, env, incarnation, bucket, stats, at) VALUES ('chat', 'prod', 'inc', 0, '{}', 1)");
    w.sql("INSERT INTO dir_deployments (project, env, incarnation, version_id, at) VALUES ('chat', 'prod', 'inc', 'v9', 1)");
    for (const env of ["prod", "staging"]) {
      w.sql(`INSERT INTO gidx_builds (project, env, index_id, name, build) VALUES ('chat', '${env}', 'a', 'orders.by_ref', 7)`);
      w.sql(`INSERT INTO gidx_accepted (project, env, index_id, build, accepted) VALUES ('chat', '${env}', 'a', 7, '["org:a"]')`);
      w.sql(`INSERT INTO proj_versions (project, env, proj_id, shard, version, shapes) VALUES ('chat', '${env}', 'p', 'org', 1, '{}')`);
    }
    // Another environment's rows stay.
    w.sql("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES ('chat', 'staging', 'org:s', 'org', 's', 1)");
    w.sql("UPDATE environments SET dir_layout = 'buckets', dir_buckets = 32, dir_incarnation = 'inc', dir_gen = 1, root_do_id = 'r'");
  };
  const catalogOf = (w: World) => ({
    shards: w.sql("SELECT shard FROM shards WHERE env = 'prod' ORDER BY shard").map((r) => r.shard),
    buckets: w.sql("SELECT COUNT(*) AS n FROM shard_buckets")[0]!.n,
    deployments: w.sql("SELECT COUNT(*) AS n FROM dir_deployments")[0]!.n,
  });
  const registryWrite = /^(UPDATE environments SET dir_layout|DELETE FROM (shards|shard_buckets|dir_deployments))/;

  it("deletes the Worker, then its rows (sentinels included) and directory/instance columns; history and other envs stay", async () => {
    const w = await deployed();
    seed(w);
    const history = w.sql("SELECT COUNT(*) AS n FROM deployments")[0]!.n;
    const from = w.cf.calls.length;
    const r = await destroy(w.project, opts(w));
    expect(r.warnings).toEqual([]);
    expect(r.deleted).toContain("registry catalog of chat/prod (3 shard rows)");
    // Order: the Worker's deletion succeeded before the registry's first write.
    const calls = w.cf.calls.slice(from);
    const workerDel = calls.findIndex((c) => c.method === "DELETE" && c.path.startsWith(`/workers/scripts/${W}?`));
    const firstWrite = calls.findIndex((c) => /\/query$/.test(c.path) && registryWrite.test(String(c.json?.sql)));
    expect(workerDel).toBeGreaterThanOrEqual(0);
    expect(firstWrite).toBeGreaterThan(workerDel);
    expect(catalogOf(w)).toEqual({ shards: [], buckets: 0, deployments: 0 });
    expect(w.envRow()).toMatchObject({ dir_layout: null, dir_buckets: null, dir_incarnation: null, dir_gen: 0, instance_id: null, instance_at: 0, root_do_id: null, shard_ns_id: null });
    expect(w.sql("SELECT COUNT(*) AS n FROM deployments")[0]!.n).toBe(history);
    expect(w.sql("SELECT shard FROM shards WHERE env = 'staging'")).toEqual([{ shard: "org:s" }]);
    // A shard's name, and what the next environment of this name would take for its own.
    for (const table of ["gidx_builds", "gidx_accepted", "proj_versions"]) expect([table, w.sql(`SELECT env FROM ${table}`)]).toEqual([table, [{ env: "staging" }]]);
    // A new Worker later: nothing stale, a plain fresh reservation.
    w.lines.length = 0;
    w.clock.ms = T0 + 5000;
    await w.run();
    expect(notes(w.lines)).toEqual([RESERVED]);
    expect(w.envRow().instance_at).toBe(T0 + 5000);
  });

  it("a failed Worker deletion keeps the whole catalog", async () => {
    const w = await deployed();
    seed(w);
    const before = catalogOf(w);
    const cols = w.dirCols();
    w.hooks.push((path, init) => {
      if (init?.method === "DELETE" && path.endsWith(`/workers/scripts/${W}`)) throw new TypeError("fetch failed");
    });
    await expect(destroy(w.project, opts(w))).rejects.toThrow();
    expect(w.cf.workers.has(W)).toBe(true);
    expect(catalogOf(w)).toEqual(before);
    expect(w.dirCols()).toEqual(cols);
  });

  it("a crash between the Worker's deletion and the registry step: a warning, and the re-run completes it", async () => {
    const w = await deployed();
    seed(w);
    let gone = false;
    w.hooks.push((path, init) => {
      if (init?.method === "DELETE" && path.endsWith(`/workers/scripts/${W}`)) gone = true;
      else if (gone && typeof init?.body === "string" && /DELETE FROM shards/.test(init.body)) throw new TypeError("fetch failed");
    });
    const r = await destroy(w.project, opts(w));
    expect(r.warnings).toEqual([expect.stringMatching(/^the registry kept chat\/prod's shard catalog \(.+\): re-run `ember destroy --env prod --yes`$/)]);
    expect(w.cf.workers.has(W)).toBe(false);
    expect(catalogOf(w).shards).toHaveLength(3);
    w.hooks.length = 0;
    const again = await destroy(w.project, opts(w));
    expect(again.warnings).toEqual([]);
    expect(catalogOf(w)).toEqual({ shards: [], buckets: 0, deployments: 0 });
    expect(w.envRow()).toMatchObject({ dir_layout: null, instance_id: null, instance_at: 0 });
  });

  it("refuses while a directory operation holds the registry lock, deleting nothing", async () => {
    const w = await deployed();
    seed(w);
    const lock = await DirectoryLock.acquire(w.exec, "chat", "prod", "migrate");
    await expect(destroy(w.project, opts(w))).rejects.toThrow(/^ember destroy refuses to delete ember-chat-prod: chat\/prod: migrate holds the directory lock since .* Nothing was deleted\.$/);
    expect(w.cf.workers.has(W)).toBe(true);
    expect(catalogOf(w).shards).toHaveLength(3);
    await lock.release();
  });

  it("refuses while a deploy is in its last step, deleting nothing; one that began after the check keeps the registry's rows", async () => {
    const w = await deployed();
    seed(w);
    const lock = await DeployLease.acquire(w.exec, "chat", "prod", "deploy");
    await expect(destroy(w.project, opts(w))).rejects.toThrow(/^ember destroy refuses to delete ember-chat-prod: chat\/prod: deploy:\S+ holds the deploy lock since .* Nothing was deleted\.$/);
    expect(w.cf.workers.has(W)).toBe(true);
    await expect(forgetEnvironment(w.exec, "chat", "prod")).rejects.toThrow("holds the deploy lock");
    expect(catalogOf(w).shards).toHaveLength(3);
    // A lock that is over keeps nobody out: its deploy was killed.
    await w.exec("UPDATE environments SET deploy_op_until = 1");
    await destroy(w.project, opts(w));
    expect(catalogOf(w).shards).toEqual([]);
    await lock.release();
  });
});

describe("ember shards directory prune --previous-instance (§7.3, X-M5)", () => {
  /** A recreated Worker that holds data (refused by deploy), with rows of the previous instance. */
  async function recreatedWithData() {
    const w = await deployed();
    w.report("org:old1", T0 + 1);
    w.report("org:old2", T0 + 2);
    w.sentinel("org");
    await w.deleteByHand();
    await w.recreateByHand();
    w.rt.migration = { layout: "global", root: "none", maxRowid: 3 };
    await expect(w.run()).rejects.toThrow(RecreationError);
    w.clock.ms = T0 + 100_000;
    w.lines.length = 0;
    return w;
  }
  const audit = (w: World) => w.sql("SELECT at, actor, via, role, project, env, shard, action, target, args, outcome, status, error, finished_at FROM audit_log ORDER BY id");

  it("needs --yes, and refuses (writing nothing) on an unknown or when the live Worker's catalog cannot be read", async () => {
    const w = await deployed();
    await expect(pruneCommand(w.pruneDeps(), {})).rejects.toThrow(/Re-run with --yes\.$/);
    await w.deleteByHand();
    await w.recreateByHand();
    w.rt.migration = 503;
    await expect(pruneCommand(w.pruneDeps(), { yes: true })).rejects.toThrow(/^cannot tell whether ember-chat-prod was recreated \(.*\); nothing was deleted$/);
    const v = await recreatedWithData();
    v.rt.liveShards = 503;
    const cols = v.dirCols();
    await expect(pruneCommand(v.pruneDeps(), { yes: true })).rejects.toThrow(
      /^the live Worker's shard catalog could not be read \(GET \/api\/_ember\/shards answered HTTP 503: a bucket could not be read\), so its own rows cannot be told from the previous instance's; nothing was deleted$/,
    );
    expect(v.dirCols()).toEqual({ ...cols, dir_op: null });
    expect(v.sql("SELECT COUNT(*) AS n FROM shards")[0]!.n).toBe(3);
    for (const x of [w, v]) {
      expect(audit(x)).toEqual([]);
      expect(x.envRow().dir_op).toBeNull();
    }
  });

  it("confirms the recreation, deletes the previous instance's rows (sentinels kept), records itself in audit_log; deploy then delivers", async () => {
    const w = await recreatedWithData();
    const old = w.envRow();
    // A shard of the new Worker that reported before the prune (below the new instance_at too) and went idle: the live
    // catalog lists it, so its row is kept (it never reports again while idle, D-68).
    w.report("org:early", T0 + 50_000);
    w.rt.liveShards = ["org:early"];
    const r = await pruneCommand(w.pruneDeps(), { yes: true });
    expect(r).toEqual({ deleted: 2, confirmed: true });
    const row = w.envRow();
    expect(row.instance_id).not.toBe(old.instance_id);
    expect(row).toMatchObject({ instance_at: T0 + 100_000, shard_ns_id: null, dir_op: null });
    expect(w.sql("SELECT shard FROM shards ORDER BY shard").map((x) => x.shard)).toEqual([`org:${SENTINEL_KEY}`, "org:early"]);
    expect(audit(w)).toEqual([
      {
        at: T0 + 100_000,
        actor: "ops@example.com",
        via: "cli",
        role: "cli",
        project: "chat",
        env: "prod",
        shard: null,
        action: "shards.prune_previous_instance",
        target: W,
        args: JSON.stringify({ check: "recreated", confirmed: true, instanceAt: T0 + 100_000, deleted: 2 }),
        outcome: "ok",
        status: null,
        error: null,
        finished_at: T0 + 100_000,
      },
    ]);
    // The next deploy delivers the reserved instance to the new Worker and records its namespace.
    await w.run();
    expect(notes(w.lines)).toEqual([UNDELIVERED]);
    expect(w.envRow()).toMatchObject({ instance_id: row.instance_id, shard_ns_id: w.shardNs() });
    w.lines.length = 0;
    await w.run();
    expect(notes(w.lines)).toEqual([]);
  });

  it('the actor is "cli" when the account\'s email cannot be read', async () => {
    const w = await recreatedWithData();
    await pruneCommand(w.pruneDeps({ actor: async () => null }), { yes: true });
    expect(audit(w).map((a) => a.actor)).toEqual(["cli"]);
  });

  it("a crash after the confirmation, before the deletion: the re-run deletes the rest; each run has its audit row", async () => {
    const w = await recreatedWithData();
    const crash: RegistryExec = async (q, ...p) => {
      if (/^DELETE FROM shards/.test(q)) throw new TypeError("fetch failed");
      return w.exec(q, ...p);
    };
    await expect(pruneCommand(w.pruneDeps({ exec: crash }), { yes: true })).rejects.toThrow(/fetch failed/);
    expect(w.sql("SELECT COUNT(*) AS n FROM shards")[0]!.n).toBe(3);
    expect(w.envRow().dir_op).toBeNull();
    const confirmed = w.envRow().instance_id;
    // The recreation was confirmed by the first run: the re-run only deletes.
    expect(await pruneCommand(w.pruneDeps(), { yes: true })).toEqual({ deleted: 2, confirmed: false });
    expect(w.envRow().instance_id).toBe(confirmed);
    expect(audit(w).map((a) => [a.outcome, a.error])).toEqual([
      ["error", "fetch failed"],
      ["ok", null],
    ]);
  });

  it("a hard crash mid-deletion (lock and audit row left behind): others are refused, the re-run takes over and finishes", async () => {
    const w = await recreatedWithData();
    for (let i = 0; i < 5_001; i++) w.report(`org:bulk${i}`, T0 + 3);
    // The process dies on its second deletion (90 names each): nothing after it reaches D1 (no audit outcome, no lock release).
    let deletes = 0;
    let dead = false;
    const dying: RegistryExec = async (q, ...p) => {
      if (dead || (/^DELETE FROM shards/.test(q) && ++deletes === 2)) {
        dead = true;
        throw new Error("process killed");
      }
      return w.exec(q, ...p);
    };
    await expect(pruneCommand(w.pruneDeps({ exec: dying }), { yes: true })).rejects.toThrow(/process killed/);
    expect(String(w.envRow().dir_op)).toMatch(/^prune:/);
    expect(w.sql("SELECT COUNT(*) AS n FROM shards")[0]!.n).toBe(5_004 - 90);
    await expect(DirectoryLock.acquire(w.exec, "chat", "prod", "migrate")).rejects.toThrow(/prune holds the directory lock/);
    await expect(w.run()).rejects.toThrow(/prune holds the directory lock/);
    expect(await pruneCommand(w.pruneDeps(), { yes: true })).toEqual({ deleted: 5_003 - 90, confirmed: false });
    expect(w.sql("SELECT shard FROM shards").map((x) => x.shard)).toEqual([`org:${SENTINEL_KEY}`]);
    expect(audit(w).map((a) => a.outcome)).toEqual(["started", "ok"]);
    expect(w.envRow().dir_op).toBeNull();
  });

  it("without a confirmed recreation (instance_at = 0) there is nothing to delete", async () => {
    const w = await deployed();
    w.sql("UPDATE environments SET instance_at = 0");
    w.report("org:a", 1);
    expect(await pruneCommand(w.pruneDeps(), { yes: true })).toEqual({ deleted: 0, confirmed: false });
    expect(w.lines.at(-1)).toBe("chat/prod: no recreation was ever confirmed (instance_at = 0): nothing to delete");
    expect(w.sql("SELECT COUNT(*) AS n FROM shards")[0]!.n).toBe(1);
  });
});

describe("ember shards directory reregister --secrets-only (§4.3, V6)", () => {
  it("needs --yes; refuses a newer upload, a Worker this CLI did not upload and an unknown, uploading nothing and releasing its lock", async () => {
    const w = await deployed();
    await expect(w.secretsOnly({})).rejects.toThrow(/every Durable Object resets and every WebSocket reconnects\. Re-run with --yes\.$/);
    w.cf.addVersion(W, []);
    await expect(w.secretsOnly()).rejects.toThrow(/the latest uploaded version is not the one deployed to 100%/);
    expect(w.envRow().dir_op).toBeNull();

    // A Worker recreated by another tool: its version was never recorded, so nothing is uploaded.
    const r = await deployed();
    await r.deleteByHand();
    await r.recreateByHand();
    const uploads = r.uploads();
    await expect(r.secretsOnly()).rejects.toThrow(/was not uploaded by this CLI .*Run `ember deploy --env prod`/);
    expect(r.uploads()).toBe(uploads);
    expect(r.envRow().dir_op).toBeNull();
    // A recorded version whose capabilities cannot be read: fail closed.
    const u = await deployed();
    await u.run();
    u.rt.down.add(u.active());
    const before = u.uploads();
    await expect(u.secretsOnly()).rejects.toThrow(/^cannot tell whether ember-chat-prod was recreated \(.*\); nothing was uploaded$/);
    expect(u.uploads()).toBe(before);
    expect(u.envRow().dir_op).toBeNull();
  });

  it("a re-run takes over by compare-and-set to its own holder: the earlier run's release and deploy fail, one of two re-runs wins", async () => {
    const w = await deployed();
    const earlier = await DirectoryLock.acquire(w.exec, "chat", "prod", "reregister-secrets");
    let rival: unknown = null;
    // A second re-run reads the same holder and swaps first (between this re-run's read and its own swap).
    const racing: RegistryExec = async (q, ...p) => {
      if (rival === null && /SET dir_op = \?, dir_op_at = .* AND dir_op = \?/.test(q)) rival = await DirectoryLock.acquire(w.exec, "chat", "prod", "reregister-secrets", { rerun: true });
      return w.exec(q, ...p);
    };
    await expect(DirectoryLock.acquire(racing, "chat", "prod", "reregister-secrets", { rerun: true })).rejects.toThrow(/reregister-secrets holds the directory lock/);
    const winner = rival as DirectoryLock;
    expect(winner.holder).not.toBe(earlier.holder);
    expect(w.envRow().dir_op).toBe(winner.holder);
    // The earlier run, still alive: its release changes nothing, and its deploy is refused.
    expect(await earlier.release()).toBe(false);
    expect(w.envRow().dir_op).toBe(winner.holder);
    await expect(w.run({ directory: { holder: earlier.holder, bundleHash: "f".repeat(64), secretsOnly: true } })).rejects.toThrow(/the directory lock is no longer this migration's/);
    // Another operation is still refused; the winner releases.
    await expect(DirectoryLock.acquire(w.exec, "chat", "prod", "prune", { rerun: true })).rejects.toThrow(/reregister-secrets holds the directory lock/);
    expect(await winner.release()).toBe(true);
    expect(w.envRow().dir_op).toBeNull();
  });

  it("a deploy is refused while it holds the lock; a crashed run's lock is taken over by its re-run", async () => {
    const w = await deployed();
    await w.run(); // a version this CLI recorded
    let during: unknown = null;
    const crashed = w.secretsOnly(
      { yes: true },
      {
        deploySecrets: async () => {
          during = await w.run().catch((e: unknown) => e);
          throw new Error("process killed");
        },
        exec: async (q, ...p) => {
          if (/SET dir_op = NULL/.test(q)) throw new Error("process killed");
          return w.exec(q, ...p);
        },
      },
    );
    await expect(crashed).rejects.toThrow(/process killed/);
    expect((during as Error).message).toMatch(/reregister-secrets holds the directory lock/);
    expect(String(w.envRow().dir_op)).toMatch(/^reregister-secrets:/);
    await w.secretsOnly();
    expect(w.envRow().dir_op).toBeNull();
    expect(w.cf.versionSecrets.get(w.active())!.get("EMBER_INSTANCE_ID")).toBe(w.envRow().instance_id);
  });
});

describe("review probes (#359 reviewer A, D-68)", () => {
  it("probe M1: prune keeps the rows the live (new) Worker reported before the confirmation", async () => {
    const w = await deployed();
    w.report("org:old1", T0 + 1);
    await w.deleteByHand();
    await w.recreateByHand();
    // The new Worker registers and reports a shard (that is why /shards/migration shows data), then goes idle.
    w.clock.ms = T0 + 50_000;
    w.report("org:live", T0 + 50_000);
    w.rt.migration = { layout: "global", root: "none", maxRowid: 1 };
    // The live Worker's catalog lists it (the world's catalog is set by the test).
    w.rt.liveShards = ["org:live"];
    await expect(w.run()).rejects.toThrow(RecreationError);
    w.clock.ms = T0 + 100_000;
    await pruneCommand(w.pruneDeps(), { yes: true });
    // The previous Worker's row is gone, the live Worker's row is kept (it never reports again while idle).
    expect(w.sql("SELECT shard FROM shards ORDER BY shard").map((x) => x.shard)).toEqual(["org:live"]);
  });

  it("probe M2: reregister --secrets-only refuses to replace deployed code this CLI did not build", async () => {
    const w = await deployed();
    // Another tool deploys a hotfix (different code); the secrets are kept (keep_bindings). Nothing was removed.
    const hotfix = w.cf.addVersion(W, []);
    w.cf.deployNow(W, [{ version_id: hotfix, percentage: 100 }]);
    const uploads = w.uploads();
    await expect(w.secretsOnly()).rejects.toThrow();
    expect(w.uploads()).toBe(uploads);
  });

  it("probe M3: a Shard namespace that is not listed is an unknown (skip), never a recreation", async () => {
    const w = await deployed();
    const d = (await readDirectoryEnv(w.exec, "chat", "prod"))!;
    const base = await w.live();
    for (const secrets of [[], base.secrets]) {
      const c = await checkInstance({ exec: w.exec, project: "chat", env: "prod", d, live: { ...base, secrets: secrets.length ? secrets : [], shardNs: null }, readVersion: w.readVersion, migration: async () => ({ layout: "global", n: null, incarnation: null, root: "none", dirDoId: null, maxRowid: 0 }) });
      if (secrets.length) expect(c.kind).toBe("ok");
      else expect(c).toEqual({ kind: "skip", reason: "the Worker's Shard namespace is not listed" });
    }
  });

  it("M3 end to end: a namespaces listing without the Shard class skips with a note and resets nothing", async () => {
    const w = await deployed();
    await w.deleteByHand();
    await w.recreateByHand();
    // The listing omits Shard (more than one page of namespaces, a transient gap).
    w.cf.nsIds.delete(`${W}/Shard`);
    const cols = w.dirCols();
    await w.run({ fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const r = await w.fetchImpl(input, init);
      if (!new URL(String(input)).pathname.endsWith("/workers/durable_objects/namespaces")) return r;
      const body = (await r.json()) as { result: Array<{ class: string }> };
      return Response.json({ ...body, result: body.result.filter((n) => n.class !== "Shard") });
    }) as typeof fetch });
    expect(w.lines.filter((l) => /recreation check/.test(l))).toEqual(["  note: recreation check skipped: the Worker's Shard namespace is not listed"]);
    expect(w.dirCols()).toEqual(cols);
  });

  it("m2: no namespace recorded and a deployed version reporting another instance: refused naming prune, nothing recorded; prune confirms and records it", async () => {
    const w = await deployed();
    // Delivery was never recorded (a crash after the deploy), then another tool recreated the Worker with another value.
    w.sql("UPDATE environments SET shard_ns_id = NULL");
    w.cf.secretsOf(W).set("EMBER_INSTANCE_ID", "f".repeat(32));
    w.cf.deployNow(W, [{ version_id: w.cf.addVersion(W, []), percentage: 100 }]);
    const cols = w.dirCols();
    const uploads = w.uploads();
    const err = await w.run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecreationError);
    expect((err as Error).message).toBe(
      "ember-chat-prod runs another EMBER_INSTANCE_ID than the registry's, and the registry recorded no Shard namespace to tell whether the Worker was recreated. Nothing was uploaded. If it was recreated, run `ember shards directory prune --previous-instance --env prod --yes`: it confirms the recreation (resetting the registry's directory state for the new Worker) and deletes the previous instance's registry rows; then deploy again.",
    );
    expect(w.uploads()).toBe(uploads);
    expect(w.dirCols()).toEqual(cols);
    // The operator confirms: a new instance, the live namespace recorded; the next deploy re-sends the instance.
    expect(await pruneCommand(w.pruneDeps(), { yes: true })).toMatchObject({ confirmed: true });
    const id = String(w.envRow().instance_id);
    expect(w.envRow().shard_ns_id).toBe(w.shardNs());
    await w.run();
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBe(id);
    w.lines.length = 0;
    await w.run();
    expect(notes(w.lines)).toEqual([]);
  });

  it("prune on a recreated Worker that carries its own instance records its namespace: one prune, then the next deploy re-sends (Gitar on #359)", async () => {
    const w = await deployed();
    await w.deleteByHand();
    // Another tool recreates it with a secret of its own, deployed, and the new Worker holds data.
    w.cf.secretsOf(W).set("EMBER_INSTANCE_ID", "e".repeat(32));
    await w.recreateByHand();
    w.rt.migration = { layout: "global", root: "none", maxRowid: 2 };
    await expect(w.run()).rejects.toThrow(/was recreated .* already holds data/);
    expect(await pruneCommand(w.pruneDeps(), { yes: true })).toMatchObject({ confirmed: true });
    const id = String(w.envRow().instance_id);
    expect(w.envRow().shard_ns_id).toBe(w.shardNs());
    w.lines.length = 0;
    await w.run();
    expect(notes(w.lines)).toEqual([expect.stringMatching(/^  warning: a deployed version of ember-chat-prod reports another EMBER_INSTANCE_ID/)]);
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBe(id);
    w.lines.length = 0;
    await w.run();
    expect(notes(w.lines)).toEqual([]);
  });

  it("destroy: a lock released between the reset's compare-and-set and its read is retried, never skipped (Gitar on #359)", async () => {
    const w = await deployed();
    w.report("org:a", T0 + 1);
    w.sql("UPDATE environments SET dir_gen = 4");
    let flipped = false;
    // An operation holds the lock at the reset's first try and releases it before the read.
    const opts = { env: "prod", yes: true, token: "t", accountId: "acc", fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (!flipped && /dir_op IS NULL AND .* RETURNING 1 AS ok/.test(body) && /instance_at = 0/.test(body)) {
        flipped = true;
        w.sql("UPDATE environments SET dir_op = 'migrate:x', dir_op_at = 1");
        const r = await w.fetchImpl(input, init);
        w.sql("UPDATE environments SET dir_op = NULL, dir_op_at = NULL");
        return r;
      }
      return w.fetchImpl(input, init);
    }) as typeof fetch, sleep: async () => {}, log: () => {} };
    const r = await destroy(w.project, opts);
    expect(flipped).toBe(true);
    expect(r.warnings).toEqual([]);
    expect(w.envRow()).toMatchObject({ dir_gen: 0, instance_id: null, instance_at: 0 });
    expect(w.sql("SELECT COUNT(*) AS n FROM shards")[0]!.n).toBe(0);
  });

  it("m3: an undelivered instance goes only to the registry's own directory (root recorded)", async () => {
    const w = await deployed();
    w.sql("UPDATE environments SET shard_ns_id = NULL, root_do_id = 'root-1'");
    w.removeSecretByHand();
    // Another directory (a Worker recreated by another tool in the window): refused, nothing written.
    w.rt.migration = { layout: "global", root: "decided", maxRowid: 0, dirDoId: "root-2" };
    const cols = w.dirCols();
    await expect(w.run()).rejects.toThrow(
      /^ember-chat-prod has no EMBER_INSTANCE_ID, and its directory \(layout global, root root-2\) is not the registry's \(layout global, root root-1\), and the registry recorded no Shard namespace/,
    );
    expect(w.dirCols()).toEqual(cols);
    // Unreadable: skipped with a note, nothing sent.
    w.rt.migration = 503;
    await w.run();
    expect(w.lines.filter((l) => /recreation check/.test(l))).toEqual([expect.stringMatching(/^  note: recreation check skipped: GET \/api\/_ember\/shards\/migration could not be read/)]);
    expect(w.lastSecrets().EMBER_INSTANCE_ID).toBeUndefined();
    // The registry's own directory: sent.
    w.rt.migration = { layout: "global", root: "decided", maxRowid: 0, dirDoId: "root-1" };
    w.lines.length = 0;
    await w.run();
    expect(notes(w.lines)).toEqual([UNDELIVERED]);
    expect(w.envRow()).toMatchObject({ shard_ns_id: w.shardNs(), root_do_id: "root-1" });
  });

  it("m5: a directory operation that takes the lock after destroy's check keeps its state; destroy warns", async () => {
    const w = await deployed();
    w.report("org:a", T0 + 1);
    w.hooks.push((path, init) => {
      if (init?.method === "DELETE" && path.endsWith(`/workers/scripts/${W}`)) w.sql("UPDATE environments SET dir_op = 'migrate:x', dir_op_at = 1, dir_migrate = '{}'");
    });
    const r = await destroy(w.project, { env: "prod", yes: true, token: "t", accountId: "acc", fetch: w.fetchImpl, sleep: async () => {}, log: () => {} });
    expect(r.warnings).toEqual([expect.stringMatching(/^the registry kept chat\/prod's shard catalog \(chat\/prod: migrate holds the directory lock since .*\): re-run `ember destroy --env prod --yes`$/)]);
    expect(w.envRow()).toMatchObject({ dir_op: "migrate:x", dir_migrate: "{}" });
    expect(w.sql("SELECT shard FROM shards").map((x) => x.shard)).toEqual(["org:a"]);
  });

  it("n2: a directory operation's own deploy never confirms a recreation or a stale registry", async () => {
    for (const recreate of [true, false]) {
      const w = await deployed();
      const lock = await DirectoryLock.acquire(w.exec, "chat", "prod", "migrate");
      await w.deleteByHand();
      if (recreate) await w.recreateByHand();
      const cols = w.dirCols();
      await expect(w.run({ directory: { holder: lock.holder, bundleHash: "f".repeat(64) } })).rejects.toThrow(/a directory operation's deploy never confirms that; nothing was uploaded/);
      expect(w.dirCols()).toEqual(cols);
    }
  });
});
