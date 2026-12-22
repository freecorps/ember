// `ember replicas migrate` (#220 slice 3, docs/design/replicated-snapshots.md §11.3, D-73): the orchestrator against a
// node:sqlite registry (D1's clock the test's) and an in-memory runtime answering the admin endpoints as `global:main`
// does (`/replicas/migration` status, pause, resume, abort, verify; the bookmark; the capabilities). Every precondition
// refusal; a crash after each step resumes from `rep_migrate` to the same result; a verify mismatch stops with the pause
// set; `--abort` before the resume deploys the previous version and clears the pause (resumably), and is refused after
// it; the lineage re-verified when it changed; the measured pause and the refused count recorded; `--dry-run` and
// `--unlock`. The runtime's own side of these steps (a real Shard and R2): packages/runtime/test/replicated-migrate.test.ts.
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { D1_NOW_MS, DIRECTORY_TABLES_DDL, DirectoryLock, migrateDirectoryRegistry, readDirectoryEnv, type RegistryExec } from "../src/directory-registry.ts";
import { REGISTRY_DDL } from "../src/registry.ts";
import { readReplicasMigrateRecord, replicasMigrateCommand, ReplicasMigrateError, type ReplicasMigrateDeps, type ReplicasMigrateOptions } from "../src/replicas-migrate.ts";

const P = "chat";
const E = "prod";
type Step = "capabilities" | "status" | "bookmark" | "pause" | "deploy" | "verify" | "resume" | "abort" | "deployVersion";

/** `global:main` as its admin endpoints show it, in memory (times on the runtime's own clock). */
function runtime() {
  const s = {
    features: ["replicas/publish", "replicas/migration"],
    replicated: true,
    layout: "push" as "push" | "migrating" | "pull",
    paused: null as { at: number; refused: number } | null,
    lineage: null as [number, string] | null,
    /** `rep_verified`: the lineage the last matching verify of this pause recorded (a fresh pause and the abort drop it);
     * resume acts only on it, the CLI's lineage asserting it (Gitar on #370). */
    verified: null as [number, string] | null,
    /** Verify calls answered `ready: false` before the first snapshot is published. */
    notReady: 1,
    mismatch: false,
    groups: [{ g: "g1", rows: 3, bytes: 120 }],
    maxRows: 20_000,
    /** The step that throws once (a crash or a lost answer), and whether the step ran before it threw. */
    failOn: null as Step | null,
    failAfter: false,
    /** Calls of `failOn` let through before the one that throws. */
    failSkip: 0,
    now: 5_000,
    calls: [] as Step[],
    /** Resume answers `lineage_changed` this many times (global:main started another lineage). */
    lineageChanges: 0,
    /** Resume commits, then answers `not_published` this many times (no marked head in R2 yet; the pause stays). */
    notPublished: 0,
    /** Resume commits, then answers `lineage_changed` this many times: a turn of its wait started a new lineage (R2 lost
     * the head; review A-m3). The pause stays; verify is answered after the commit too, as global:main does. */
    lineageAfterCommit: 0,
    /** A matching verify whose record is gone right after its answer this many times (a restore of global:main into
     * the pause, to before the verify). */
    verifyLost: 0,
    /** A verify answer after which the pause is gone this many times (a restore of global:main to before it). */
    pauseLost: 0,
  };
  const g = { g: "g1", source: { rows: 3, hash: "h-src" } };
  const step = <T>(name: Step, fn: () => T): T => {
    s.calls.push(name);
    if (s.failOn === name && s.failSkip-- <= 0) {
      s.failOn = null;
      if (s.failAfter) fn();
      throw new Error(`crash at ${name}`);
    }
    return fn();
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const refuse = (code: string) => json({ ok: false, error: { code, message: code } }, 409);
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const p = url.pathname;
    if (p === "/api/_ember/capabilities") return step("capabilities", () => json({ ok: true, level: 31, features: s.features }));
    if (p === "/api/_ember/bookmark") return step("bookmark", () => json({ ok: true, bookmark: { bookmark: `bm-${s.now}` } }));
    if (!s.replicated) return json({ ok: false, error: { code: "no_replicated_tables", message: "none" } }, 404);
    if (p === "/api/_ember/replicas/migration/verify") {
      return step("verify", () => {
        if (s.layout === "push") return refuse("not_bound");
        if (s.notReady-- > 0) return json({ ok: true, ready: false, reason: "the head is behind", lineage: s.lineage });
        if (s.pauseLost > 0) {
          s.pauseLost--;
          s.paused = null;
        }
        if (!s.mismatch) s.verified = s.verifyLost-- > 0 ? null : s.lineage;
        return json({ ok: true, ready: true, lineage: s.lineage, seq: 7, match: !s.mismatch, groups: [{ ...g, r2: s.mismatch ? { rows: 2, hash: "h-other" } : g.source, match: !s.mismatch }] });
      });
    }
    if (p === "/api/_ember/replicas/migration" && init?.method !== "POST") return step("status", () => json({ ok: true, layout: s.layout, bound: s.layout !== "push", paused: s.paused, lineage: s.lineage, seq: 7, targets: s.layout === "pull" ? 0 : 2, groups: s.groups, maxRows: s.maxRows, maxBytes: 32 * 1024 * 1024 }));
    if (body.pause) {
      return step("pause", () => {
        if (s.layout === "pull") return refuse("layout_committed");
        if (!s.paused) s.verified = null; // a fresh pause: the verify of an earlier run does not carry over
        s.paused ??= { at: s.now, refused: 0 };
        return json({ ok: true, paused: s.paused });
      });
    }
    if (body.abort) {
      return step("abort", () => {
        if (s.layout === "pull") return refuse("layout_committed");
        const was = s.paused;
        s.paused = null;
        s.verified = null;
        return json({ ok: true, paused: was, resumedAt: s.now });
      });
    }
    if (body.resume) {
      return step("resume", () => {
        if (s.layout === "push") return refuse("not_bound");
        if (s.lineageChanges > 0) {
          s.lineageChanges--;
          s.lineage = [s.lineage![0] + 1, "n2"];
          return refuse("lineage_changed");
        }
        const same = (a: [number, string] | null | undefined, b: [number, string] | null | undefined) => !!a && !!b && a[0] === b[0] && a[1] === b[1];
        const want = (body.lineage as [number, string] | undefined) ?? s.verified;
        if (!same(s.verified, want)) return refuse("not_verified");
        if (s.layout !== "pull" && !s.paused) return refuse("not_paused");
        if (!same(want, s.lineage)) return refuse("lineage_changed");
        s.layout = "pull";
        if (s.lineageAfterCommit > 0) {
          s.lineageAfterCommit--;
          s.lineage = [s.lineage![0] + 1, `c${s.lineage![0] + 1}`];
          return refuse("lineage_changed");
        }
        if (s.notPublished > 0) {
          s.notPublished--;
          return refuse("not_published");
        }
        s.now += 25_000; // the pause lasted from the pause's time to here
        const was = s.paused;
        s.paused = null;
        return json({ ok: true, layout: "pull", paused: was, resumedAt: s.now, lineage: s.lineage });
      });
    }
    throw new Error(`unexpected ${init?.method ?? "GET"} ${p} ${JSON.stringify(body)}`);
  }) as typeof fetch;
  return { s, fetchImpl, step };
}

function registry() {
  const db = new DatabaseSync(":memory:");
  const clock = { ms: 1_800_000_000_000 };
  const stmts = new Map<string, StatementSync>(); // one prepared statement per SQL text, for the test's lifetime
  const exec: RegistryExec = async (sql, ...params) => {
    const q = sql.replaceAll(D1_NOW_MS, String(clock.ms));
    let stmt = stmts.get(q);
    if (!stmt) stmts.set(q, (stmt = db.prepare(q)));
    return /RETURNING|^\s*SELECT/i.test(q) ? (stmt.all(...(params as Array<string | number | null>)) as Array<Record<string, unknown>>) : (stmt.run(...(params as Array<string | number | null>)), []);
  };
  for (const q of [...REGISTRY_DDL, ...DIRECTORY_TABLES_DDL]) db.exec(q);
  return { db, clock, exec };
}

async function setup(o: { hash?: string | null } = {}) {
  const reg = registry();
  await migrateDirectoryRegistry(reg.exec, { tables: false });
  await reg.exec("INSERT INTO environments (project, env, worker, created_at, updated_at) VALUES (?, ?, ?, 0, 0)", P, E, "ember-chat-prod");
  await reg.exec("INSERT INTO deployments (project, env, worker, version_id, at, bundle_hash, replicated) VALUES (?, ?, 'w', 'v1', 1, ?, 1)", P, E, o.hash === undefined ? "h1" : o.hash);
  const rt = runtime();
  const log: string[] = [];
  const versions = { deployed: "v1" as string | null, latest: "v1" as string | null };
  const deploys: Array<{ holder?: string; bundleHash?: string; version?: string }> = [];
  const r2 = { result: "exists" as "exists" | "created" | { unavailable: string } };
  const flags = { bundle: true, deployable: true };
  const sleeps: number[] = [];
  const deps: ReplicasMigrateDeps = {
    exec: reg.exec,
    project: P,
    env: E,
    admin: { url: "https://ember-chat-prod.acme.workers.dev", adminToken: "t", fetch: rt.fetchImpl },
    versions: async () => ({ ...versions }),
    bundleSupports: () => flags.bundle,
    deployable: async () => {
      if (!flags.deployable) throw new Error("nothing was deployed: ember/auth.config.ts is missing an option");
    },
    bucket: async () => r2.result,
    deploy: async ({ holder, bundleHash }) => {
      expect((await readDirectoryEnv(reg.exec, P, E))?.op).toBe(holder); // the deploy runs under the migration's lock
      rt.step("deploy", () => {
        deploys.push({ holder, bundleHash });
        // The deploy restarts global:main with `migrating`: its publisher starts lineage 1 (the pause is durable).
        rt.s.layout = "migrating";
        rt.s.lineage = [1, "n1"];
        rt.s.now += 20_000;
        reg.clock.ms += 20_000;
        versions.deployed = versions.latest = `v${deploys.length + 1}`;
      });
    },
    deployVersion: async (version) => {
      rt.step("deployVersion", () => {
        deploys.push({ version });
        if (rt.s.layout === "migrating") rt.s.layout = "push";
        versions.deployed = versions.latest = version;
      });
    },
    sleep: async (ms) => void sleeps.push(ms),
    log: (l) => log.push(l),
  };
  const run = (opts: Partial<ReplicasMigrateOptions> = {}) => replicasMigrateCommand(deps, { yes: true, ...opts });
  const record = () => readReplicasMigrateRecord(reg.exec, P, E);
  const env = async () => (await reg.exec("SELECT rep_layout, dir_op FROM environments WHERE project = ? AND env = ?", P, E))[0]!;
  return { reg, rt, deps, log, run, record, env, deploys, versions, r2, flags, sleeps };
}

const expectDone = async (w: Awaited<ReturnType<typeof setup>>) => {
  const rec = (await w.record())!;
  expect(rec).toMatchObject({ step: "done", bookmark: expect.stringMatching(/^bm-/), previousVersion: "v1", bundleHash: "h1", lineage: expect.any(Array), verified: { seq: 7, groups: [{ g: "g1", rows: 3, hash: "h-src" }] } });
  expect(rec.pausedAt).toBeDefined();
  expect(rec.resumedAt).toBeGreaterThanOrEqual(rec.pausedAt!);
  expect(await w.env()).toEqual({ rep_layout: "pull", dir_op: null });
  expect(w.rt.s).toMatchObject({ layout: "pull", paused: null });
  return rec;
};

describe("ember replicas migrate, start to finish (§11.3)", () => {
  it("a resume answering not_published (committed, no marked head in R2 yet) is asked again until it lands; past the bound the pause stays (Mira)", async () => {
    const w = await setup();
    w.rt.s.notPublished = 2;
    await w.run();
    await expectDone(w);
    expect(w.rt.s.calls.filter((c) => c === "resume")).toHaveLength(3);
    expect(w.sleeps).toEqual([1_000, 2_000, 2_000]); // one verify not ready yet, then two resume retries
    // Never landing: 15 attempts, then the error; committed, the pause kept, the lock held, the record at `verified`.
    const x = await setup();
    x.rt.s.notPublished = 99;
    await expect(x.run()).rejects.toThrow(/not_published|no marked head/);
    expect(x.rt.s.calls.filter((c) => c === "resume")).toHaveLength(15);
    expect(x.rt.s).toMatchObject({ layout: "pull", paused: { at: 5_000 } });
    expect(await x.record()).toMatchObject({ step: "verified" });
    expect((await x.env()).dir_op).toMatch(/^replicas-migrate:/);
  });


  it("a project whose deploy would refuse is refused before the lock while the deploy is ahead, and never past it: writes are paused", async () => {
    const w = await setup();
    w.flags.deployable = false;
    await expect(w.run()).rejects.toThrow(/is missing an option/);
    expect(w.rt.s.calls).toEqual([]);
    expect(await w.record()).toBeNull();
    expect((await w.env()).dir_op).toBeNull();
    // Paused, with the deploy still to do.
    w.flags.deployable = true;
    w.rt.s.failOn = "deploy";
    await expect(w.run()).rejects.toThrow(/crash at deploy/);
    w.flags.deployable = false;
    await expect(w.run({ resume: true })).rejects.toThrow(/is missing an option/);
    expect(await w.record()).toMatchObject({ step: "paused" });
    // Deployed, then verified: what is left lifts the pause.
    for (const [failOn, step] of [["verify", "deployed"], ["resume", "verified"]] as const) {
      const x = await setup();
      x.rt.s.failOn = failOn;
      await expect(x.run()).rejects.toThrow(`crash at ${failOn}`);
      expect(await x.record()).toMatchObject({ step });
      x.flags.deployable = false;
      await x.run({ resume: true });
      await expectDone(x);
    }
  });

  it("refuses without --yes and prints the consequences; nothing changes", async () => {
    const w = await setup();
    await expect(w.run({ yes: false })).rejects.toThrow(/re-run with --yes/);
    expect(w.log.join("\n")).toMatch(/NO way back to push after the resume/);
    expect(await w.record()).toBeNull();
    expect(w.rt.s.calls).toEqual([]);
  });

  it("every step in order under the lock: bookmark, pause, deploy (migrating), verify, resume; the pause measured; the lock released", async () => {
    const w = await setup();
    // Two replicated commits refused during the pause (the runtime counts them).
    const origDeploy = w.deps.deploy;
    w.deps.deploy = async (o) => {
      w.rt.s.paused!.refused = 2;
      await origDeploy(o);
    };
    const rec = await w.run();
    await expectDone(w);
    expect(w.rt.s.calls.filter((c) => c !== "status" && c !== "capabilities")).toEqual(["bookmark", "pause", "deploy", "verify", "verify", "resume"]);
    expect(rec).toMatchObject({ pauseMs: 45_000, refused: 2, pause: { at: 5_000, refused: 2 }, lineage: [1, "n1"] });
    expect(w.deploys).toEqual([{ holder: expect.stringMatching(/^replicas-migrate:/), bundleHash: "h1" }]);
    expect(w.sleeps).toEqual([1_000]); // one verify not ready yet
    expect(w.log.join("\n")).toMatch(/replicated-write pause 45\.0 s .* 2 replicated commit attempt\(s\) refused/);
    // A re-run is a no-op; --abort after the resume is refused.
    const calls = w.rt.s.calls.length;
    expect(await w.run()).toMatchObject({ step: "done" });
    expect(w.rt.s.calls.length).toBe(calls);
    await expect(w.run({ abort: true })).rejects.toThrow(/the layout is committed .* no way back to push/);
  });

  it("a crash (or a lost answer) at each step resumes from rep_migrate to the same result, each step once where it must be", async () => {
    for (const crash of ["bookmark", "pause", "deploy", "verify", "resume", "status"] as const) {
      for (const after of [false, true]) {
        const w = await setup();
        w.rt.s.notReady = 0;
        w.rt.s.failOn = crash;
        w.rt.s.failAfter = after;
        const first = await w.run().then(() => null, (e: unknown) => String(e));
        expect(first, `${crash} ${after}`).toMatch(/crash at/);
        // Past the bookmark the lock stays held, so nothing deploys meanwhile.
        if (crash !== "bookmark" && crash !== "status") expect((await w.env()).dir_op, crash).toMatch(/^replicas-migrate:/);
        await w.run();
        const rec = await expectDone(w);
        // A deploy that crashed before (or after) uploading is sent again by the re-run.
        expect(w.deploys.filter((d) => d.holder).length, `${crash} ${after}`).toBe(crash === "deploy" ? (after ? 2 : 1) : 1);
        if (crash === "resume" && after) expect(rec.refused, "a lost resume answer keeps the pause read before it").toBe(0);
      }
    }
  });

  it("a verify mismatch stops with the pause set and the lock held; a retry verifies again; --abort is the way out", async () => {
    const w = await setup();
    w.rt.s.mismatch = true;
    await expect(w.run()).rejects.toThrow(/does not match global:main's tables .* the pause stays/);
    expect(w.log.join("\n")).toMatch(/g1: 3 row\(s\), DocSetHash h-src; R2 2 row\(s\), h-other  MISMATCH/);
    expect(w.rt.s.paused).not.toBeNull();
    expect((await w.record())!.step).toBe("deployed");
    await expect(w.run()).rejects.toThrow(/does not match/);
    await w.run({ abort: true });
    expect(w.rt.s).toMatchObject({ layout: "push", paused: null });
    expect(await w.env()).toEqual({ rep_layout: null, dir_op: null });
  });

  it("a lineage that changed between verify and resume is verified again (bounded)", async () => {
    const w = await setup();
    w.rt.s.lineageChanges = 1;
    w.rt.s.notReady = 0;
    await w.run();
    const rec = await expectDone(w);
    expect(rec.lineage).toEqual([2, "n2"]);
    expect(w.rt.s.calls.filter((c) => c === "verify")).toHaveLength(2);
    const w2 = await setup();
    w2.rt.s.lineageChanges = 5;
    w2.rt.s.notReady = 0;
    await expect(w2.run()).rejects.toThrow(/lineage keeps changing/);
  });

  it("a lineage that moved after the commit: verified again, resumed with the committed lineage, no pause left; also from --resume after a lost answer (Mira on #370)", async () => {
    const w = await setup();
    w.rt.s.lineageAfterCommit = 1;
    w.rt.s.notReady = 0;
    await w.run();
    const rec = await expectDone(w);
    expect(rec.lineage).toEqual([2, "c2"]);
    expect(rec.lineage).toEqual(w.rt.s.lineage);
    expect(w.rt.s.calls.filter((c) => c === "verify")).toHaveLength(2);
    expect(w.rt.s.calls.filter((c) => c === "pause")).toHaveLength(1); // never paused again (refused once committed)
    // The answer is lost (the run dies) after the commit moved the lineage: the record stays `verified` with the old
    // lineage, the pause and the lock held; `--resume` sends it, gets `lineage_changed`, verifies again and finishes.
    const x = await setup();
    x.rt.s.lineageAfterCommit = 1;
    x.rt.s.notReady = 0;
    x.rt.s.failOn = "resume";
    x.rt.s.failAfter = true;
    await expect(x.run()).rejects.toThrow(/crash at resume/);
    expect(x.rt.s).toMatchObject({ layout: "pull", paused: { at: 5_000 }, lineage: [2, "c2"] });
    expect(await x.record()).toMatchObject({ step: "verified", lineage: [1, "n1"] });
    await x.run({ resume: true });
    const rec2 = await expectDone(x);
    expect(rec2.lineage).toEqual([2, "c2"]);
    expect(rec2.lineage).toEqual(x.rt.s.lineage);
    expect(x.rt.s.calls.filter((c) => c === "verify")).toHaveLength(2);
    expect(x.rt.s.calls.filter((c) => c === "pause")).toHaveLength(1);
  });

  it("a pause lost before the resume (a restore of global:main to before it): paused again, verified again, then resumed (model I6 on #370)", async () => {
    const w = await setup();
    w.rt.s.pauseLost = 1;
    w.rt.s.notReady = 0;
    await w.run();
    const rec = await expectDone(w);
    expect(w.rt.s.calls.filter((c) => c === "pause")).toHaveLength(2);
    expect(w.rt.s.calls.filter((c) => c === "verify")).toHaveLength(2);
    expect(w.rt.s.calls.filter((c) => c === "resume")).toHaveLength(2);
    expect(rec.pause).toEqual({ at: 25_000, refused: 0 }); // the second pause, the one the resume ended
    expect(w.log.some((l) => /not_paused: pausing again/.test(l))).toBe(true);
  });

  it("a crash between that pause again and the record: `--resume` verifies again before it resumes, never resumes on the old verify (Gitar on #370)", async () => {
    const w = await setup();
    w.rt.s.pauseLost = 1;
    w.rt.s.notReady = 0;
    w.rt.s.failOn = "pause";
    w.rt.s.failSkip = 1; // the first pause (step 3) goes through; the second, after `not_paused`, lands and the run dies
    w.rt.s.failAfter = true;
    await expect(w.run()).rejects.toThrow(/crash at pause/);
    // The runtime: paused again (a fresh pause), no verify recorded. The record is back at `deployed`, never `verified`.
    expect(w.rt.s).toMatchObject({ layout: "migrating", paused: { at: 25_000 }, verified: null });
    expect(await w.record()).toMatchObject({ step: "deployed" });
    const before = w.rt.s.calls.length;
    await w.run({ resume: true });
    const rec = await expectDone(w);
    // A verify first, then one resume: none sent on the old run's lineage and refused.
    expect(w.rt.s.calls.slice(before).filter((c) => c === "verify" || c === "resume")).toEqual(["verify", "resume"]);
    expect(rec.lineage).toEqual([1, "n1"]);
  });

  it("a resume refused `not_verified` (global:main holds no verify of the lineage: a restore took it) is verified again, then resumed (Gitar on #370)", async () => {
    const w = await setup();
    w.rt.s.notReady = 0;
    w.rt.s.verifyLost = 1;
    await w.run();
    await expectDone(w);
    expect(w.rt.s.calls.filter((c) => c === "verify" || c === "resume")).toEqual(["verify", "resume", "verify", "resume"]);
    expect(w.log.some((l) => /not_verified: verifying again/.test(l))).toBe(true);
  });

  it("verify keeps answering not ready: stops after its attempts with the pause set", async () => {
    const w = await setup();
    w.rt.s.notReady = 1_000;
    await expect(w.run()).rejects.toThrow(/has not published every group yet \(the head is behind\): the pause stays/);
    expect(w.sleeps).toHaveLength(19);
  });
});

describe("preconditions and the lock (§11.3 step 1)", () => {
  it("each refusal, before anything changes: the lock freed, no pause", async () => {
    const cases: Array<[string, (w: Awaited<ReturnType<typeof setup>>) => void, RegExp]> = [
      ["split", (w) => void (w.versions.deployed = null), /no single version serves 100% of traffic/],
      ["newer upload", (w) => void (w.versions.latest = "v9"), /the latest uploaded version is not the deployed one/],
      ["bundle", (w) => void (w.flags.bundle = false), /the bundle built here has no pull layout/],
      ["runtime", (w) => void (w.rt.s.features = ["replicas/publish"]), /the deployed runtime has no pull support/],
      ["cap", (w) => void (w.rt.s.groups = [{ g: "g1", rows: 20_001, bytes: 10 }]), /group g1 holds 20001 row\(s\) .* above the cap/],
      ["no R2", (w) => void (w.r2.result = { unavailable: "Please enable R2" }), /R2 is not available to the token .*Please enable R2/],
      ["committed", (w) => void (w.rt.s.layout = "pull"), /global:main already runs the pull layout/],
      ["no replicated tables", (w) => void (w.rt.s.replicated = false), /the deployed schema has no \.replicated\(\) tables/],
    ];
    for (const [name, arrange, msg] of cases) {
      const w = await setup();
      arrange(w);
      await expect(w.run(), name).rejects.toThrow(msg);
      expect(w.rt.s.calls.filter((c) => c === "bookmark" || c === "pause"), name).toEqual([]);
      expect((await w.env()).dir_op, name).toBeNull();
    }
  });

  it("no bundle hash recorded for the deployed version: refused before the bookmark", async () => {
    const w = await setup({ hash: null });
    await expect(w.run()).rejects.toThrow(/recorded no bundle hash for the deployed version v1/);
    expect(w.rt.s.calls).not.toContain("bookmark");
  });

  it("another operation's lock refuses; --unlock is only its own and needs --yes; a broken lock stops the run at its next write", async () => {
    const w = await setup();
    const other = await DirectoryLock.acquire(w.reg.exec, P, E, "migrate");
    await expect(w.run()).rejects.toThrow(/migrate holds the directory lock/);
    await expect(w.run({ unlock: true })).rejects.toThrow(/not ember replicas migrate's/);
    await other.release();
    w.rt.s.failOn = "deploy";
    await expect(w.run()).rejects.toThrow(/crash at deploy/);
    await expect(w.run({ unlock: true, yes: false })).rejects.toThrow(/pass --yes/);
    await w.run({ unlock: true });
    expect((await w.env()).dir_op).toBeNull();
    // The unlocked record resumes under a new holder.
    await w.run();
    await expectDone(w);
  });

  it("a resumed run refuses once its bookmark nears the end of the PITR window", async () => {
    const w = await setup();
    w.rt.s.failOn = "deploy";
    await expect(w.run()).rejects.toThrow(/crash at deploy/);
    w.reg.clock.ms += 29 * 86_400_000 + 1;
    await expect(w.run()).rejects.toThrow(/within a day of PITR's 30 days: run migrate --abort --yes/);
  });
});

describe("--abort (§11.3) and --dry-run", () => {
  it("before the resume: the previous version deployed again, the pause cleared, the lock released; targets unchanged (push)", async () => {
    const w = await setup();
    w.rt.s.mismatch = true;
    await expect(w.run()).rejects.toThrow(/does not match/);
    await expect(w.run({ abort: true, yes: false })).rejects.toThrow(/--abort deploys the version deployed before the migration \(v1\)/);
    const rec = await w.run({ abort: true });
    expect(rec).toMatchObject({ step: "aborted", bookmark: expect.any(String) });
    expect(w.deploys.at(-1)).toEqual({ version: "v1" });
    expect(w.rt.s).toMatchObject({ layout: "push", paused: null });
    expect(await w.env()).toEqual({ rep_layout: null, dir_op: null });
    // D-73: a restore of global:main into the window brings the pause back after the abort; --abort clears it again.
    await w.run({ abort: true, yes: true });
    expect(w.log.at(-1)).toMatch(/no migration to abort/);
    w.rt.s.paused = { at: 1, refused: 0 };
    await expect(w.run({ abort: true, yes: false })).rejects.toThrow(/paused again \(a restore of global:main into its window\?\): pass --yes/);
    const deploys = w.deploys.length;
    expect(await w.run({ abort: true, yes: true })).toMatchObject({ step: "aborted" });
    expect(w.rt.s.paused).toBeNull();
    expect(w.deploys).toHaveLength(deploys);
    expect(w.log.at(-1)).toMatch(/the pause a restore brought back is cleared/);
    // A fresh run after the abort starts over (a new bookmark).
    w.rt.s.mismatch = false;
    await w.run();
    await expectDone(w);
  });

  it("a crashed abort resumes at its step: the redeploy, then the pause", async () => {
    for (const crash of ["deployVersion", "abort"] as const) {
      const w = await setup();
      w.rt.s.mismatch = true;
      await expect(w.run()).rejects.toThrow(/does not match/);
      w.rt.s.failOn = crash;
      await expect(w.run({ abort: true })).rejects.toThrow(/crash at/);
      expect((await w.record())!.step, crash).toBe("aborting");
      await w.run({ abort: true });
      expect((await w.record())!.step, crash).toBe("aborted");
      expect(w.deploys.filter((d) => d.version).length, crash).toBe(1);
      expect(w.rt.s, crash).toMatchObject({ layout: "push", paused: null });
    }
  });

  it("paused but stopped before the deploy: --abort deploys nothing, clears the pause", async () => {
    const w = await setup();
    w.rt.s.failOn = "deploy";
    await expect(w.run()).rejects.toThrow(/crash at deploy/);
    await w.run({ abort: true });
    expect(w.deploys.filter((d) => d.version)).toEqual([{ version: "v1" }]); // step 4 may have run: the previous version again
    expect(w.rt.s.paused).toBeNull();
  });

  it("a resume that ran but whose answer was lost: --abort refuses and names migrate, which records it", async () => {
    const w = await setup();
    w.rt.s.notReady = 0;
    w.rt.s.failOn = "resume";
    w.rt.s.failAfter = true;
    await expect(w.run()).rejects.toThrow(/crash at resume/);
    await expect(w.run({ abort: true })).rejects.toThrow(/the layout is committed .*run `ember replicas migrate --env prod --yes` to record it/);
    await w.run();
    await expectDone(w);
  });

  it("`rep_layout` is recorded before the resume is sent; a resume that never committed is aborted, and the abort takes it back first (review A-M2)", async () => {
    const w = await setup();
    w.rt.s.notReady = 0;
    w.rt.s.failOn = "resume"; // before the runtime ran it: not committed
    let atResume: unknown = null;
    const fetch0 = w.deps.admin.fetch!;
    w.deps.admin = { ...w.deps.admin, fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.body && String(init.body).includes('"resume"')) atResume = (await w.env()).rep_layout;
      return fetch0(input, init);
    }) as typeof fetch };
    await expect(w.run()).rejects.toThrow(/crash at resume/);
    expect(atResume).toBe("pull");
    expect(await w.env()).toEqual({ rep_layout: "pull", dir_op: expect.stringMatching(/^replicas-migrate:/) });
    expect(w.rt.s.layout).toBe("migrating");
    w.rt.s.failOn = "deployVersion";
    await expect(w.run({ abort: true })).rejects.toThrow(/crash at deployVersion/);
    expect((await w.env()).rep_layout).toBeNull(); // taken back before the redeploy
    await w.run({ abort: true });
    expect(await w.env()).toEqual({ rep_layout: null, dir_op: null });
    expect(w.rt.s).toMatchObject({ layout: "push", paused: null });
  });

  it("a re-run after a resume that never committed resumes, not \"already pull\" (review A-M2)", async () => {
    const w = await setup();
    w.rt.s.notReady = 0;
    w.rt.s.failOn = "resume";
    await expect(w.run()).rejects.toThrow(/crash at resume/);
    expect((await w.env()).rep_layout).toBe("pull");
    await w.run();
    await expectDone(w);
  });

  it("--dry-run reports the groups, the estimate and the preconditions, and writes nothing", async () => {
    const w = await setup();
    w.rt.s.groups = [{ g: "g1", rows: 30_000, bytes: 10 }];
    await w.run({ dryRun: true });
    expect(w.log.join("\n")).toMatch(/layout push; 2 push target\(s\); g1 30000 row\(s\)[\s\S]*group g1 holds 30000 row\(s\)[\s\S]*nothing was changed/);
    expect(await w.record()).toBeNull();
    expect(w.rt.s.calls.filter((c) => c === "bookmark" || c === "pause")).toEqual([]);
  });

  it("refuses with no recorded migration to abort, and an abort before the pause frees the lock", async () => {
    const w = await setup();
    expect(await w.run({ abort: true })).toBeNull();
    expect(w.log.join("\n")).toMatch(/no migration to abort/);
    await expect(w.run({ abort: true, yes: true })).resolves.toBeNull();
    expect(ReplicasMigrateError.name).toBe("ReplicasMigrateError");
  });
});
