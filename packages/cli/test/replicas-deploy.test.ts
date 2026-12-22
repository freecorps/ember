// `ember deploy` and `.replicated()` tables' pull layout (#220 slice 3, docs/design/replicated-snapshots.md §11, D-73
// Q3): a new environment (no replicated table deployed yet) gets the R2 bucket, the `EMBER_REPLICAS` binding and
// `EMBER_REPLICAS_LAYOUT=pull`, and the registry records the layout; a re-deploy changes nothing; an environment that
// already runs replicated tables on push stays on push with the note to run `ember replicas migrate`; the layout floor
// refuses a runtime without the layout (registry or global:main's status); no R2: a warning and push. Against the fake
// Cloudflare account (versions as the API keeps them) and its node:sqlite D1.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { projectFrom, validateConfig, type EmberConfigFile, type Project } from "../src/config.ts";
import { decideReplicasLayout, deploy, readReplicasPause, readReplicasStatus, ReplicasFloorError, type DeployOptions, type ReplicasFacts } from "../src/deploy/index.ts";
import { destroy } from "../src/destroy.ts";
import { DirectoryLock, type RegistryExec } from "../src/directory-registry.ts";
import { REGISTRY_DDL } from "../src/registry.ts";
import { runtimeReplicasLayout } from "../src/build.ts";
import { readReplicasMigrateRecord, replicasMigrateCommand, type ReplicasMigrateDeps } from "../src/replicas-migrate.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `replicas-deploy-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function repo(extra: Partial<EmberConfigFile> = {}): Project {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} }, ...extra });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config, null, 2));
  return projectFrom(dir, config);
}

const CODE = "export default { fetch() { return new Response('ok') } }";
const W = "ember-chat-prod";
const BASE = `https://${W}.acme.workers.dev`;
const BUCKET = "ember-chat-prod-replicas";
const rates = { name: "rates", fields: {}, indexes: [], replicated: {} };
/** A prebuilt input: `replicated` puts a `.replicated()` table in its schema; `layout` is the runtime's marker. */
const bundle = (o: { replicated?: boolean; layout?: number | null; sha?: string } = {}): NonNullable<DeployOptions["prebuilt"]> => ({
  build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: o.sha ?? "f".repeat(64), auth: null, replicasLayout: o.layout === undefined ? 1 : o.layout },
  hasCrons: false,
  schemaVersion: "a".repeat(64),
  schema: { tables: o.replicated === false ? {} : { rates } } as never,
});

function world() {
  const cf = fakeAccount({ namespaces: true, versions: true });
  /** global:main's answer to `GET /api/_ember/replicas?source=global:main` (null: 503). */
  const status = { body: null as Record<string, unknown> | null, reads: 0 };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== BASE) return cf.fetchImpl(input, init);
    if (url.pathname === "/api/_ember/replicas") {
      status.reads++;
      return status.body ? Response.json({ ok: true, sources: { "global:main": status.body } }) : new Response("{}", { status: 503 });
    }
    return new Response("{}", { status: 503 });
  }) as typeof fetch;
  const db = () => [...cf.dbs.values()][0]!.db;
  const sql = (q: string, ...p: Array<string | number | null>) => db().prepare(q).all(...p) as Array<Record<string, unknown>>;
  const exec: RegistryExec = async (q, ...p) => sql(q, ...(p as Array<string | number | null>));
  const lines: string[] = [];
  const run = (project: Project, extra: Partial<DeployOptions> = {}) => deploy(project, { env: "prod", token: "t", accountId: "acc", fetch: fetchImpl, sleep: async () => {}, adminToken: "admin", prebuilt: bundle(), log: (l) => lines.push(l), ...extra });
  const lastUpload = () => cf.calls.findLast((c) => c.metadata)!.metadata.bindings as Array<{ type: string; name: string; text?: string; bucket_name?: string }>;
  const replicaBindings = () => lastUpload().filter((b) => b.name.startsWith("EMBER_REPLICAS"));
  const uploads = () => cf.calls.filter((c) => c.metadata).length;
  const bucketPosts = () => cf.calls.filter((c) => c.method === "POST" && c.path === "/r2/buckets").length;
  const envRow = () => sql("SELECT rep_layout FROM environments WHERE project = 'chat' AND env = 'prod'")[0]!;
  const replicatedCol = () => sql("SELECT replicated FROM deployments WHERE project = 'chat' AND env = 'prod' ORDER BY id").map((r) => r.replicated);
  return { cf, status, sql, exec, lines, run, lastUpload, replicaBindings, uploads, bucketPosts, envRow, replicatedCol, fetchImpl };
}
const PULL = [
  { type: "r2_bucket", name: "EMBER_REPLICAS", bucket_name: BUCKET },
  { type: "plain_text", name: "EMBER_REPLICAS_LAYOUT", text: "pull" },
];
const sorted = (b: Array<{ name: string; type: string }>) => [...b].sort((x, y) => x.name.localeCompare(y.name));

describe("ember deploy: a new environment starts in the pull layout", () => {
  it("a first deploy with .replicated() tables provisions and binds the bucket and records the layout; a re-deploy is a no-op", async () => {
    const w = world();
    const p = repo();
    const r = await w.run(p);
    expect(r.replicas).toMatchObject({ layout: "pull", bucket: BUCKET, created: true, reason: "new environment (no replicated table deployed: registry)" });
    expect(w.cf.r2.buckets.has(BUCKET)).toBe(true);
    expect(sorted(w.replicaBindings())).toEqual(PULL);
    expect(w.envRow()).toEqual({ rep_layout: "pull" });
    expect(w.replicatedCol()).toEqual([1]);
    expect(w.lines.join("\n")).toMatch(/replicas: pull layout .*bucket ember-chat-prod-replicas \(created\)/);
    expect(w.lines.join("\n")).toMatch(/rates is \.replicated\(\) to every shard \(pull layout\): each write costs one publish/);
    // Re-deploy: the bucket is found (no creation), the same bindings, the same layout.
    const before = w.bucketPosts();
    const again = await w.run(p);
    expect(again.replicas).toMatchObject({ layout: "pull", created: false, reason: "committed (registry)" });
    expect(w.bucketPosts()).toBe(before);
    expect(sorted(w.replicaBindings())).toEqual(PULL);
    expect(w.status.reads).toBe(0); // the registry told: global:main was never asked
    // `ember destroy` deletes the bucket with the Worker.
    const out = await destroy(p, { env: "prod", yes: true, token: "t", accountId: "acc", fetch: w.fetchImpl, sleep: async () => {}, log: () => {} });
    expect(out.deleted).toContain(`bucket ${BUCKET}`);
    expect(w.cf.r2.buckets.has(BUCKET)).toBe(false);
  });

  it("a registry that never ran the directory migration (no `replicated`, `bundle_hash` or `rep_*` columns): the deploy's open adds them, then records (Mira)", async () => {
    const w = world();
    const p = repo();
    // The registry as a CLI before #218 slice 4b1 left it: the base tables only.
    const { uuid } = await w.cf.client.call<{ uuid: string }>("POST", "/d1/database", { name: "ember-registry" });
    const db = w.cf.dbs.get(uuid)!.db;
    for (const ddl of REGISTRY_DDL) db.exec(ddl);
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols("deployments")).not.toContain("replicated");
    expect(cols("environments")).not.toContain("rep_layout");
    const r = await w.run(p);
    expect(r.replicas).toMatchObject({ layout: "pull", fresh: true });
    expect(w.replicatedCol()).toEqual([1]);
    expect(w.envRow()).toEqual({ rep_layout: "pull" });
  });

  it("a dry run writes nothing, reads nothing live and refuses nothing: no bucket, no status read, no upload, even past the floor (Mira)", async () => {
    const w = world();
    const p = repo();
    await w.run(p); // committed: pull
    const calls = w.cf.calls.length;
    const bucketsBefore = w.bucketPosts();
    w.status.body = { enabled: true, publish: { layout: "pull" } };
    // A runtime without the layout: a real deploy refuses it (the floor); a dry run reports a plan and uploads nothing.
    const dry = await w.run(p, { dryRun: true, prebuilt: bundle({ layout: null }) });
    expect(dry).toMatchObject({ dryRun: true, versionId: null });
    expect(w.status.reads).toBe(0);
    expect(w.bucketPosts()).toBe(bucketsBefore);
    expect(w.cf.calls.slice(calls).filter((c) => c.method !== "GET" && !/\/d1\/database\/[^/]+\/query$/.test(c.path))).toEqual([]);
    expect(w.lines.join("\n")).toMatch(/replicas: the layout is decided by the real deploy/);
  });

  it("an environment whose deploys never had .replicated() tables adding one is new: pull", async () => {
    const w = world();
    const p = repo();
    await w.run(p, { prebuilt: bundle({ replicated: false }) });
    expect(w.replicaBindings()).toEqual([]);
    expect(w.bucketPosts()).toBe(0);
    expect(w.replicatedCol()).toEqual([0]);
    const r = await w.run(p);
    expect(r.replicas).toMatchObject({ layout: "pull", created: true });
    expect(sorted(w.replicaBindings())).toEqual(PULL);
  });

  it("an environment already running .replicated() tables on push stays on push, with the migrate note; no bucket", async () => {
    const w = world();
    const p = repo();
    await w.run(p, { prebuilt: bundle({ layout: null }) }); // an older runtime: push
    expect(w.replicaBindings()).toEqual([]);
    expect(w.lines.join("\n")).toMatch(/the bundled runtime predates the pull layout/);
    w.lines.length = 0;
    const r = await w.run(p);
    expect(r.replicas).toMatchObject({ layout: null, reason: "push" });
    expect(w.replicaBindings()).toEqual([]);
    expect(w.bucketPosts()).toBe(0);
    expect(w.envRow()).toEqual({ rep_layout: null });
    expect(w.lines.join("\n")).toMatch(/stay on push in prod; move them to the pull layout with `ember replicas migrate --env prod --yes`/);
    expect(w.lines.join("\n")).toMatch(/costs 0 deliveries/); // push's cost note
  });

  it("deploys an older CLI recorded (replicated unknown): global:main's status decides; unreadable on an existing Worker: push", async () => {
    for (const [answer, layout] of [[{ enabled: false }, "pull"], [{ enabled: true }, null], [null, null]] as const) {
      const w = world();
      const p = repo();
      await w.run(p, { prebuilt: bundle({ replicated: false }) });
      w.sql("UPDATE deployments SET replicated = NULL");
      w.status.body = answer;
      const r = await w.run(p);
      expect(r.replicas?.layout, JSON.stringify(answer)).toBe(layout);
      expect(w.status.reads).toBe(1);
      if (answer === null) expect(r.replicas?.note).toMatch(/could not be told/);
    }
  });

  it("no R2 on the account: a warning, and push (no binding); the next deploy with R2 stays push (the note)", async () => {
    const w = world();
    w.cf.r2.disabled = true;
    const p = repo();
    const r = await w.run(p);
    expect(r.replicas).toMatchObject({ layout: null, reason: "push (no R2)" });
    expect(w.replicaBindings()).toEqual([]);
    expect(w.envRow()).toEqual({ rep_layout: null });
    expect(w.lines.join("\n")).toMatch(/warning: R2 is not available to this token .*stay on push; enable R2 and run `ember replicas migrate --env prod --yes`/);
    w.cf.r2.disabled = false;
    expect((await w.run(p)).replicas).toMatchObject({ layout: null, reason: "push" });
  });

  it("a schema without .replicated() tables binds nothing and makes no R2 call", async () => {
    const w = world();
    const r = await w.run(repo(), { prebuilt: bundle({ replicated: false }) });
    expect(r.replicas).toBeUndefined();
    expect(w.cf.calls.some((c) => c.path.startsWith("/r2/"))).toBe(false);
  });
});

describe("the layout floor (§11.2) and the reserved names", () => {
  it("the workspace's @freecorps/ember-runtime declares the layout the floor and migrate read: ember.replicasLayout 1 (Mira)", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const declared = (JSON.parse(readFileSync(join(here, "../../runtime/package.json"), "utf8")) as { ember?: { replicasLayout?: number } }).ember?.replicasLayout;
    expect(declared).toBe(1);
    expect(runtimeReplicasLayout(join(here, ".."))).toBe(1); // resolved as esbuild resolves the bundle's runtime
  });


  it("refuses a runtime without the layout once the environment committed it (registry), before anything is uploaded", async () => {
    const w = world();
    const p = repo();
    await w.run(p);
    const uploads = w.uploads();
    await expect(w.run(p, { prebuilt: bundle({ layout: null }) })).rejects.toThrow(ReplicasFloorError);
    await expect(w.run(p, { prebuilt: bundle({ layout: null }) })).rejects.toThrow(/predates it \(no pull support\).*nothing was uploaded/);
    expect(w.uploads()).toBe(uploads);
    // The floor holds even when the schema dropped its replicated tables: the binding stays.
    const r = await w.run(p, { prebuilt: bundle({ replicated: false }) });
    expect(r.replicas).toMatchObject({ layout: "pull" });
    expect(sorted(w.replicaBindings())).toEqual(PULL);
  });

  it("global:main reporting publish.layout pull refuses it too when the registry did not record the layout", async () => {
    const w = world();
    const p = repo();
    await w.run(p, { prebuilt: bundle({ replicated: false }) });
    w.sql("UPDATE deployments SET replicated = NULL");
    w.status.body = { enabled: true, publish: { layout: "pull" } };
    await expect(w.run(p, { prebuilt: bundle({ layout: null }) })).rejects.toThrow(ReplicasFloorError);
  });

  it("a commit the registry missed (deploys recorded with replicated tables, no rep_layout): global:main's status is the floor (Gitar r4853751211)", async () => {
    const w = world();
    const p = repo();
    await w.run(p, { prebuilt: bundle({ layout: null }) }); // push: `deployments.replicated` = 1, no rep_layout
    expect(w.replicatedCol()).toEqual([1]);
    // `ember replicas migrate`'s resume committed `pub_layout`, and its `rep_layout` write never landed.
    w.status.body = { enabled: true, publish: { layout: "pull" } };
    const uploads = w.uploads();
    await expect(w.run(p, { prebuilt: bundle({ layout: null }) })).rejects.toThrow(/predates it \(no pull support\).*nothing was uploaded/);
    expect(w.uploads()).toBe(uploads);
    const r = await w.run(p);
    expect(r.replicas).toMatchObject({ layout: "pull", reason: "committed (global:main reports it)", bucket: BUCKET });
    expect(sorted(w.replicaBindings())).toEqual(PULL);
    expect(w.envRow()).toEqual({ rep_layout: "pull" }); // recorded now: the next deploy asks global:main nothing
    const reads = w.status.reads;
    await w.run(p);
    expect(w.status.reads).toBe(reads);
  });

  it("an ember replicas migrate left unfinished (its lock broken with --unlock) refuses an ordinary deploy; done or aborted does not", async () => {
    for (const [step, refused] of [["verified", true], ["deployed", true], ["aborting", true], ["aborted", false], ["done", false]] as const) {
      const w = world();
      const p = repo();
      await w.run(p, { prebuilt: bundle({ layout: null }) });
      w.sql("UPDATE environments SET rep_migrate = ? WHERE project = 'chat' AND env = 'prod'", JSON.stringify({ step }));
      const uploads = w.uploads();
      if (refused) {
        await expect(w.run(p), step).rejects.toThrow(new RegExp(`ember replicas migrate did not finish \\(step ${step}\\).*nothing was uploaded`));
        expect(w.uploads(), step).toBe(uploads);
      } else {
        expect((await w.run(p)).replicas, step).toMatchObject({ layout: null, reason: "push" });
        expect(w.uploads(), step).toBe(uploads + 1);
      }
    }
  });

  it("a resume committed in global:main whose answer was lost, the lock broken with --unlock: the next ember deploy keeps pull; one never committed is refused (review A-M2)", async () => {
    for (const committed of [true, false]) {
      const w = world();
      const p = repo();
      await w.run(p, { prebuilt: bundle({ layout: null }) }); // an existing environment on push
      await w.run(p); // a later deploy whose runtime has the layout: still push (replicated = 1 recorded)
      expect(w.replicatedCol()).toEqual([1, 1]);
      // global:main as its admin endpoints show it; the resume's answer is lost (after the commit, or before it).
      const rt = { layout: "push" as "push" | "migrating" | "pull", paused: null as { at: number; refused: number } | null, statusReads: 0 };
      const json = (b: unknown, status = 200) => Response.json(b, { status });
      const rtFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.origin !== BASE) return w.fetchImpl(input, init);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        switch (url.pathname) {
          case "/api/_ember/capabilities":
            return json({ ok: true, level: 31, features: ["replicas/publish", "replicas/migration"] });
          case "/api/_ember/bookmark":
            return json({ ok: true, bookmark: { bookmark: "bm-1" } });
          case "/api/_ember/replicas":
            rt.statusReads++;
            return json({ ok: true, sources: { "global:main": { enabled: true, ...(rt.layout === "push" ? {} : { publish: { layout: rt.layout } }) } } });
          case "/api/_ember/replicas/migration/verify":
            return json({ ok: true, ready: true, lineage: [1, "n1"], seq: 3, match: true, groups: [{ g: "g1", source: { rows: 1, hash: "h" }, r2: { rows: 1, hash: "h" }, match: true }] });
          case "/api/_ember/replicas/migration":
            if (init?.method !== "POST") return json({ ok: true, layout: rt.layout, bound: rt.layout !== "push", paused: rt.paused, lineage: [1, "n1"], seq: 3, targets: 1, groups: [{ g: "g1", rows: 1, bytes: 10 }], maxRows: 20_000, maxBytes: 1 << 25 });
            if (body.pause) return json({ ok: true, paused: (rt.paused ??= { at: 1, refused: 0 }) });
            if (body.resume) {
              if (committed) rt.layout = "pull";
              throw new TypeError("fetch failed: the answer was lost");
            }
        }
        return new Response("{}", { status: 503 });
      }) as typeof fetch;
      const lastVersion = () => String(w.sql("SELECT version_id FROM deployments WHERE project = 'chat' AND env = 'prod' ORDER BY id DESC LIMIT 1")[0]!.version_id);
      const deps: ReplicasMigrateDeps = {
        exec: w.exec,
        project: "chat",
        env: "prod",
        admin: { url: BASE, adminToken: "admin", fetch: rtFetch },
        versions: async () => ({ deployed: lastVersion(), latest: lastVersion() }),
        deployable: async () => {},
        bundleSupports: () => true,
        bucket: async () => "exists",
        deploy: async ({ holder, bundleHash }) => {
          await w.run(p, { fetch: rtFetch, replicas: { holder, bundleHash, layout: "migrating" } });
          rt.layout = "migrating";
        },
        deployVersion: async () => {},
        sleep: async () => {},
        log: () => {},
      };
      await expect(replicasMigrateCommand(deps, { yes: true })).rejects.toThrow(/the answer was lost/);
      expect(await readReplicasMigrateRecord(w.exec, "chat", "prod")).toMatchObject({ step: "verified" });
      // Recorded before the resume was sent, whatever its answer.
      expect(w.envRow()).toEqual({ rep_layout: "pull" });
      await replicasMigrateCommand(deps, { unlock: true, yes: true });
      const uploads = w.uploads();
      const reads = rt.statusReads;
      if (committed) {
        const r = await w.run(p, { fetch: rtFetch });
        expect(r.replicas).toMatchObject({ layout: "pull", reason: "committed (registry)" });
        expect(sorted(w.replicaBindings())).toEqual(PULL);
        expect(rt.statusReads).toBe(reads + 1); // the unfinished migration's status read
        expect(w.lines.join("\n")).toMatch(/ember replicas migrate did not record its end \(step verified\), and global:main reports the pull layout committed: this deploy keeps pull/);
        // Migrate then records it (the resume again: committed, the pause cleared).
      } else {
        await expect(w.run(p, { fetch: rtFetch })).rejects.toThrow(/ember replicas migrate did not finish \(step verified\) and global:main reports the migrating layout: .*nothing was uploaded/);
        expect(w.uploads()).toBe(uploads);
      }
    }
  });

  it("a pause left after the migration ended (a restore into its window) is reported by ember deploy (review A-m6)", async () => {
    for (const [step, paused, want] of [
      ["aborted", { at: 1_700_000_000_000, refused: 3 }, /warning: replicated writes in prod are paused \(since 2023-11-14T22:13:20\.000Z, 3 commit attempt\(s\) refused\) although ember replicas migrate was aborted .*ember replicas migrate --env prod --abort --yes/],
      ["done", { at: 1_700_000_000_000, refused: 0 }, /although ember replicas migrate finished .*global:main clears it at boot when R2's marked head is of the lineage the migration verified; otherwise verify, then resume: POST \/api\/_ember\/replicas\/migration\/verify, then POST \/api\/_ember\/replicas\/migration \{ resume: true \}/],
      ["aborted", null, null],
    ] as const) {
      const w = world();
      const p = repo();
      await w.run(p, { prebuilt: bundle({ layout: null }) });
      w.sql("UPDATE environments SET rep_migrate = ? WHERE project = 'chat' AND env = 'prod'", JSON.stringify({ step }));
      if (step === "done") w.sql("UPDATE environments SET rep_layout = 'pull' WHERE project = 'chat' AND env = 'prod'");
      let reads = 0;
      const f = (async (input: string | URL | Request, init?: RequestInit) => {
        if (new URL(String(input)).pathname !== "/api/_ember/replicas/migration") return w.fetchImpl(input, init);
        reads++;
        return Response.json({ ok: true, layout: step === "done" ? "pull" : "push", paused });
      }) as typeof fetch;
      await w.run(p, { fetch: f, ...(step === "done" ? {} : { prebuilt: bundle({ layout: null }) }) });
      expect(reads, step).toBe(1);
      if (want) expect(w.lines.join("\n"), step).toMatch(want);
      else expect(w.lines.join("\n")).not.toMatch(/are paused/);
    }
  });

  it("the status reads send the admin token only where checkCredentialUrl allows (review A-m5)", async () => {
    let sent = 0;
    const f = (async () => {
      sent++;
      return Response.json({});
    }) as unknown as typeof fetch;
    for (const read of [readReplicasStatus, readReplicasPause]) {
      await expect(read({ url: "http://ember-chat-prod.example.com", adminToken: "admin", env: "prod", fetch: f })).rejects.toThrow(/Refusing to send the admin token over plain http/);
      await expect(read({ url: "ftp://x", adminToken: "admin", env: "prod", fetch: f })).rejects.toThrow(/only https:\/\/ URLs/);
    }
    expect(sent).toBe(0);
    // A mounted runtime keeps its base path.
    const urls: string[] = [];
    const g = (async (input: string | URL) => {
      urls.push(String(input));
      return new Response("{}", { status: 503 });
    }) as unknown as typeof fetch;
    expect(await readReplicasStatus({ url: "https://x.example.com/ember/", adminToken: "a", env: "prod", fetch: g })).toBeNull();
    expect(urls).toEqual(["https://x.example.com/ember/api/_ember/replicas?source=global:main"]);
  });

  it("ember.json vars may not name EMBER_REPLICAS or EMBER_REPLICAS_LAYOUT", async () => {
    const w = world();
    for (const name of ["EMBER_REPLICAS", "EMBER_REPLICAS_LAYOUT"]) {
      await expect(w.run(repo({ environments: { prod: { vars: { [name]: "pull" } } } }))).rejects.toThrow(new RegExp(`${name} is a name ember deploy sets for \\.replicated\\(\\) tables`));
    }
  });

  it("an ordinary deploy refuses while ember replicas migrate holds the registry lock", async () => {
    const w = world();
    const p = repo();
    await w.run(p, { prebuilt: bundle({ layout: null }) });
    await DirectoryLock.acquire(w.exec, "chat", "prod", "replicas-migrate");
    await expect(w.run(p)).rejects.toThrow(/replicas-migrate holds the directory lock/);
  });

  it("migrate's step-4 deploy sends `migrating` under its lock, of the deployed bundle", async () => {
    const w = world();
    const p = repo();
    await w.run(p, { prebuilt: bundle({ layout: null, sha: "e".repeat(64) }) });
    const lock = await DirectoryLock.acquire(w.exec, "chat", "prod", "replicas-migrate");
    await expect(w.run(p, { prebuilt: bundle({ sha: "e".repeat(64) }), replicas: { holder: lock.holder, bundleHash: "d".repeat(64), layout: "migrating" } })).rejects.toThrow(/is not the deployed version's/);
    const r = await w.run(p, { prebuilt: bundle({ sha: "e".repeat(64) }), replicas: { holder: lock.holder, bundleHash: "e".repeat(64), layout: "migrating" } });
    expect(r.replicas).toMatchObject({ layout: "migrating", reason: "ember replicas migrate, step 4", bucket: BUCKET });
    expect(sorted(w.replicaBindings())).toEqual([PULL[0], { type: "plain_text", name: "EMBER_REPLICAS_LAYOUT", text: "migrating" }]);
    expect(w.envRow()).toEqual({ rep_layout: null }); // only the resume commits it
  });
});

describe("decideReplicasLayout (D-73 Q3)", () => {
  const base: ReplicasFacts = { schemaReplicated: true, registryLayout: null, runtimeSupports: true, previous: null, status: null, workerExists: true };
  it("decides from the registry, then global:main's status, then a Worker-creating deploy", () => {
    expect(decideReplicasLayout({ ...base, previous: false }, "prod").layout).toBe("pull");
    expect(decideReplicasLayout({ ...base, previous: true }, "prod").layout).toBeNull();
    expect(decideReplicasLayout({ ...base, status: { enabled: false, layout: null } }, "prod").layout).toBe("pull");
    expect(decideReplicasLayout({ ...base, status: { enabled: true, layout: null } }, "prod").layout).toBeNull();
    expect(decideReplicasLayout({ ...base, workerExists: false }, "prod")).toMatchObject({ layout: "pull", reason: "new environment (a Worker-creating deploy)" });
    expect(decideReplicasLayout({ ...base }, "prod").note).toMatch(/could not be told/);
    expect(decideReplicasLayout({ ...base, schemaReplicated: false, previous: false }, "prod").layout).toBeNull();
    expect(() => decideReplicasLayout({ ...base, registryLayout: "pull", migrate: { layout: "migrating" } }, "prod")).toThrow(/nothing to deploy/);
    expect(() => decideReplicasLayout({ ...base, runtimeSupports: false, migrate: { layout: "migrating" } }, "prod")).toThrow(ReplicasFloorError);
  });
});
