// The bucketed catalog's losses on the CLI side (#218 slice 5a′, docs/design/catalog.md §4.4, §4.3 m10, §4.5 M3/Y5,
// §15 rows 4 and 8): the seeded allocator (V9) against a node:sqlite registry, `ack-loss <L>` against that registry, an
// in-memory directory root answering `/shards/migration` and `/shards/losses` as the runtime does with a registry bound,
// and the fake account's deployments history: the lock, the per-version check, the holding period (history and the
// `dir_deployments` fallback), a crash between its steps and the resume, the shed rule, the conservative-loss rule, the
// unconditional root re-send (BB5) and the deploy's; the archive scrub's refusals. A `global` environment reaches none.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  ackLossCommand,
  allocateLoss,
  cloudflareHistory,
  holdingStart,
  LEGACY_WAIT_MS,
  lossVerdict,
  LossError,
  registryLosses,
  RETRY_MAX_MS,
  scrubFacts,
  scrubRefusals,
  syncRootLosses,
  windowOf,
  type AckLossDeps,
  type LossInputs,
  type LossRow,
  type ShedRecord,
} from "../src/directory-losses.ts";
import { D1_NOW_MS, DIRECTORY_TABLES_DDL, DirectoryLock, DirectoryLockError, migrateDirectoryRegistry, type RegistryExec } from "../src/directory-registry.ts";
import type { VersionDirectory } from "../src/deploy/directory.ts";
import { REGISTRY_DDL } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";

const P = "chat";
const E = "prod";
const INC = "i0123456789abcdef0123";
const WORKER = "ember-chat-prod";
const H = 3_600_000;
const T0 = 1_800_000_000_000;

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
  for (const q of [...REGISTRY_DDL, ...DIRECTORY_TABLES_DDL]) db.exec(q);
  return { db, clock, crash, exec };
}

type RootLoss = { loss: number; cause: string; kind: string; scope: string; gen: number | null; at: number; deployedAt: number | null; ackFast: boolean } & Partial<Pick<LossRow, "rebuilt" | "conservative" | "refined">>;

/** The directory root as `/shards/migration` and `/shards/losses` show it (a registry bound: records carry their number, acks merge). */
function root(o: { layout?: "global" | "buckets" } = {}) {
  const s = {
    layout: o.layout ?? "buckets",
    state: "open" as "open" | "closed" | null,
    losses: null as { since: number; acked: number; rows: RootLoss[] } | null,
    acks: [] as Array<{ loss: number; fast?: boolean }>,
    records: [] as string[],
    calls: [] as string[],
    /** The root takes the next POST of this kind, then its answer is lost (the CLI sees a failure). */
    loseAnswer: null as "record" | "ack" | null,
    /** The root is down for POSTs of this kind (nothing taken). */
    down: null as "record" | "ack" | null,
  };
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    s.calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/api/_ember/shards/migration") {
      const b = s.layout === "buckets";
      return json({ ok: true, layout: s.layout, n: b ? 4 : null, incarnation: b ? INC : null, root: b ? "decided" : "none", dirDoId: b ? "root-1" : null, maxRowid: 0, state: b ? s.state : null, ...(b ? { losses: s.losses } : {}) });
    }
    if (url.pathname !== "/api/_ember/shards/losses" || init?.method !== "POST") return json({ ok: false, error: { code: "not_found", message: "no" } }, 404);
    if (s.layout !== "buckets") return json({ ok: false, error: { code: "not_adopted", message: "not adopted" } }, 409);
    const body = JSON.parse(String(init.body)) as { record?: RootLoss; ack?: { loss: number; fast?: boolean } };
    const kind = body.record ? "record" : "ack";
    if (s.down === kind) return json({ ok: false, error: { code: "directory_unavailable", message: "down" } }, 503);
    const l = (s.losses ??= { since: 0, acked: 0, rows: [] });
    if (body.record) {
      const r = body.record;
      if (typeof r.loss !== "number") return json({ ok: false, error: { code: "registry_allocates", message: "registry allocates" } }, 409);
      // A `bump:` record's occupancy rebuild: finished by the time anything reads it here (the root's alarm ran);
      // directory-reregister.test.ts drives the unfinished case end to end.
      if (!l.rows.some((x) => x.cause === r.cause)) l.rows.push({ ...r, ackFast: false, ...(r.cause.startsWith("bump:") ? { rebuilt: true } : {}) });
      l.since = Math.max(l.since, r.loss);
      s.records.push(r.cause);
    } else {
      const a = body.ack!;
      s.acks.push(a);
      if (a.loss > l.acked) {
        l.acked = a.loss;
        const row = l.rows.find((x) => x.loss === a.loss);
        if (row) row.ackFast = a.fast === true;
      }
      l.since = Math.max(l.since, a.loss);
    }
    if (s.loseAnswer === kind) {
      s.loseAnswer = null;
      throw new Error("the answer was lost");
    }
    return json({ ok: true, since: l.since, acked: l.acked });
  }) as typeof fetch;
  return { s, fetchImpl, admin: { url: "https://ember-chat-prod.acme.workers.dev", adminToken: "t", fetch: fetchImpl } };
}

const bucketed: VersionDirectory = { layout: "buckets", n: 4, protocol: 1, gen: 0, born: false, instance: null };

/** A bucketed environment opened at T0 (migrate's record), the bucketed version `v1` deployed at T0 (history and `dir_deployments`). */
async function setup(o: { layout?: "global" | "buckets"; history?: boolean } = {}) {
  const reg = registry();
  await migrateDirectoryRegistry(reg.exec, { tables: false });
  const b = (o.layout ?? "buckets") === "buckets";
  await reg.exec("INSERT INTO environments (project, env, worker, created_at, updated_at) VALUES (?, ?, ?, 0, 0)", P, E, WORKER);
  if (b) {
    await reg.exec("UPDATE environments SET dir_layout = 'buckets', dir_buckets = 4, dir_incarnation = ?, dir_migrate = ? WHERE project = ? AND env = ?", INC, JSON.stringify({ n: 4, incarnation: INC, step: "done", openedAt: T0 }), P, E);
    await reg.exec("INSERT INTO dir_deployments (project, env, incarnation, version_id, at) VALUES (?, ?, ?, 'v1', ?)", P, E, INC, T0 - 60_000);
  }
  const rt = root(o.layout ? { layout: o.layout } : {});
  const cf = fakeAccount({ versions: true, d1Now: () => reg.clock.ms });
  cf.clock.now = () => reg.clock.ms;
  cf.workers.add(WORKER);
  cf.addVersion(WORKER, []); // v0: before the migration (the global layout)
  cf.addVersion(WORKER, []); // v1: the bucketed layout
  reg.clock.ms -= 60_000;
  cf.deployNow(WORKER, [{ version_id: "v1", percentage: 100 }]);
  reg.clock.ms += 60_000;
  const versions = new Map<string, VersionDirectory | { error: string }>([["v0", { ...bucketed, layout: "global", n: null, protocol: null }], ["v1", bucketed]]);
  const log: string[] = [];
  const shed = { records: null as Map<number, ShedRecord | null> | null, asked: [] as Array<{ gen: number; scope: number[] }> };
  const deps: AckLossDeps = {
    exec: reg.exec,
    project: P,
    env: E,
    admin: rt.admin,
    activeVersions: async () => (cf.history.get(WORKER)?.[0]?.versions ?? []).map((v) => v.version_id),
    readVersion: async (id) => versions.get(id) ?? { error: "HTTP 404" },
    history: async () => (o.history === false ? null : cloudflareHistory(cf.client, WORKER)),
    shed: async (q) => {
      shed.asked.push({ gen: q.gen, scope: q.scope });
      return shed.records;
    },
    log: (l) => log.push(l),
  };
  const facts = () => registryLosses(reg.exec, P, E, INC);
  const flip = () => allocateLoss(reg.exec, { project: P, env: E, incarnation: INC, cause: `flip:${INC}`, kind: "legacy", scope: "all", gen: null, holder: null });
  return { reg, rt, cf, deps, log, versions, shed, facts, flip };
}

describe("the allocator (V9, seeded)", () => {
  it("one number per cause, above every counter, recorded row and the seed; a re-run is the same number", async () => {
    const w = await setup();
    expect(await w.flip()).toBe(1);
    expect(await w.flip()).toBe(1);
    const bump = () => allocateLoss(w.reg.exec, { project: P, env: E, incarnation: INC, cause: "bump:1", kind: "bump", scope: "0,2", gen: 1, seed: 7, holder: null, deployedAt: T0 });
    expect(await bump()).toBe(8); // the root's counter (seed) was 7
    expect(await bump()).toBe(8);
    expect(await w.facts()).toMatchObject({ since: 8, acked: 0, rows: [{ loss: 1, cause: `flip:${INC}`, kind: "legacy", scope: "all", gen: null }, { loss: 8, cause: "bump:1", kind: "bump", scope: "0,2", gen: 1, deployedAt: T0 }] });
  });

  it("a crash between the row and the counter: readers still see the loss; ack-loss raises the counter under its lock", async () => {
    const w = await setup();
    w.reg.crash.on = /UPDATE environments SET dir_loss_since/;
    await expect(w.flip()).rejects.toThrow(/crash/);
    expect((await w.reg.exec("SELECT dir_loss_since FROM environments"))[0]!.dir_loss_since).toBe(0);
    expect((await w.facts()).since).toBe(1); // never hidden
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS;
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
    expect(await w.reg.exec("SELECT dir_loss_since, dir_loss_acked FROM environments")).toEqual([{ dir_loss_since: 1, dir_loss_acked: 1 }]);
  });

  it("held by a lock: a statement of a broken lock records nothing", async () => {
    const w = await setup();
    const lock = await DirectoryLock.acquire(w.reg.exec, P, E, "migrate");
    await w.reg.exec("UPDATE environments SET dir_op = 'other:1'");
    await expect(allocateLoss(w.reg.exec, { project: P, env: E, incarnation: INC, cause: `flip:${INC}`, kind: "legacy", scope: "all", gen: null, holder: lock.holder })).rejects.toThrow(/lock was broken/);
    expect((await w.facts()).rows).toEqual([]);
  });
});

describe("ack-loss <L> (§4.4, §15 row 4)", () => {
  it("a legacy loss: refused inside its holding period (nothing written), acknowledged after it, and the ack sent to the root", async () => {
    const w = await setup();
    await w.flip();
    await syncRootLosses({ exec: w.reg.exec, project: P, env: E, incarnation: INC, admin: w.rt.admin });
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS - 1;
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/loss 1 is not recovered yet \(re-run after 2027-01-17T08:00:00\.000Z\)/);
    expect((await w.facts()).acked).toBe(0);
    expect(w.rt.s.acks).toEqual([]);
    expect((await w.reg.exec("SELECT dir_op FROM environments"))[0]!.dir_op).toBeNull(); // the lock is freed
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS;
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
    expect((await w.facts()).acked).toBe(1);
    expect(w.rt.s.acks).toEqual([{ loss: 1, fast: false }]);
    expect(w.rt.s.losses).toMatchObject({ since: 1, acked: 1 });
    expect(w.log).toContain(`${P}/${E}: loss 1 acknowledged`);
  });

  it("the holding period starts at the latest run of deployments that all carry the layout: a rollback restarts it", async () => {
    const w = await setup();
    await w.flip();
    w.reg.clock.ms = T0 + 10 * H;
    w.cf.deployNow(WORKER, [{ version_id: "v0", percentage: 100 }]); // a rollback to the global version
    w.reg.clock.ms = T0 + 20 * H;
    w.cf.deployNow(WORKER, [{ version_id: "v1", percentage: 100 }]); // and forward again
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS;
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/re-run after 2027-01-18T04:00:00\.000Z/); // T0 + 20 h + 48 h
    w.reg.clock.ms = T0 + 20 * H + LEGACY_WAIT_MS;
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
  });

  it("the history unreadable: the registry's dir_deployments rows (said out loud)", async () => {
    const w = await setup({ history: false });
    await w.flip();
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS;
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
    expect(w.log).toContain("  loss 1: the deployments history cannot tell when its holding period started; relying on the registry's dir_deployments rows (a rollback made by another tool is not seen)");
  });

  it("the anchor older than the listed versions, and the history showing a rollback past it: t0 is the deployment after it (said out loud)", async () => {
    const w = await setup();
    await w.flip();
    // v1 (the anchor) is not among the listed versions; a deployment of the unlisted v0 (a rollback) at T0 + 10 h, then
    // the listed v2 at T0 + 20 h. Listed oldest first: the order is not trusted.
    const history = async () => ({ deployments: [{ at: T0 + 10 * H, versions: ["v0"] }, { at: T0 + 20 * H, versions: ["v2"] }], order: new Map([["v2", 200]]) });
    const deps = { ...w.deps, history };
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS;
    await expect(ackLossCommand(deps, 1)).rejects.toThrow(/re-run after 2027-01-18T04:00:00\.000Z/); // T0 + 20 h + 48 h
    expect(w.log).toContain("  loss 1: its anchor is older than the listed versions, and the deployments history shows one of an unlisted (older) version: the holding period starts at the deployment after it, 2027-01-16T04:00:00.000Z (the conservative reading)");
    w.reg.clock.ms = T0 + 20 * H + LEGACY_WAIT_MS;
    expect(await ackLossCommand(deps, 1)).toBe(1);
  });

  it("no new-CLI deploy recorded and no history: the start is unknown, a time condition --force waives", async () => {
    const w = await setup({ history: false });
    await w.reg.exec("DELETE FROM dir_deployments");
    await w.flip();
    w.reg.clock.ms = T0 + 100 * H;
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/the holding period's start is unknown/);
    expect(await ackLossCommand(w.deps, 1, { force: true })).toBe(1);
    expect(w.log).toContain(`${P}/${E}: loss 1 acknowledged (--force)`);
  });

  it("the per-version check: an active version without the layout, or unreadable, refuses even with --force", async () => {
    const w = await setup();
    await w.flip();
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS;
    w.cf.deployNow(WORKER, [{ version_id: "v1", percentage: 90 }, { version_id: "v0", percentage: 10 }]);
    await expect(ackLossCommand(w.deps, 1, { force: true })).rejects.toThrow(/active version v0 reports the global layout/);
    w.versions.set("v0", { error: "HTTP 500" });
    await expect(ackLossCommand(w.deps, 1, { force: true })).rejects.toThrow(/active version v0: its capabilities could not be read \(HTTP 500\)/);
    expect((await w.facts()).acked).toBe(0);
  });

  it("the migration not open: a legacy loss cannot be acknowledged", async () => {
    const w = await setup();
    await w.flip();
    w.rt.s.state = "closed";
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS;
    await expect(ackLossCommand(w.deps, 1, { force: true })).rejects.toThrow(/the migration is not open/);
  });

  it("the lock: refused while another operation holds it; a crashed earlier ack-loss's lock is taken over", async () => {
    const w = await setup();
    await w.flip();
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS;
    await w.reg.exec("UPDATE environments SET dir_op = 'migrate:x'");
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(DirectoryLockError);
    expect((await w.facts()).acked).toBe(0);
    await w.reg.exec("UPDATE environments SET dir_op = 'ack-loss:crashed'");
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
    expect((await w.reg.exec("SELECT dir_op FROM environments"))[0]!.dir_op).toBeNull();
  });

  it("which loss: one not recorded, an older one while a newer exists, one already acknowledged (re-sent anyway)", async () => {
    const w = await setup();
    await w.flip();
    await allocateLoss(w.reg.exec, { project: P, env: E, incarnation: INC, cause: "root-reset:r2", kind: "bump", scope: "all", gen: 0, holder: null });
    await expect(ackLossCommand(w.deps, 3)).rejects.toThrow(/no loss 3 is recorded \(the newest is 2\)/);
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/loss 2 exists; acknowledge that one/);
    await expect(ackLossCommand(w.deps, 0)).rejects.toThrow(LossError);
    await w.reg.exec("UPDATE environments SET dir_loss_acked = 2");
    w.rt.s.acks.length = 0;
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
    expect(w.log).toContain(`${P}/${E}: loss 1 is already acknowledged (up to 2)`);
    expect(w.rt.s.acks).toEqual([{ loss: 2, fast: false }]); // BB5: every run re-sends the latest ack
  });

  it("a crash between the steps: before the compare-and-set nothing is acknowledged; after it, the root's lost answer is re-sent by the re-run", async () => {
    const w = await setup();
    await w.flip();
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS;
    w.reg.crash.on = /SET dir_loss_acked = \?/;
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/crash/);
    expect((await w.facts()).acked).toBe(0);
    expect(w.rt.s.acks).toEqual([]);
    // The lock of the crashed run (its release ran in `finally`; a killed process leaves it: taken over).
    await w.reg.exec("UPDATE environments SET dir_op = 'ack-loss:killed'");
    w.rt.s.loseAnswer = "ack";
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/the registry holds the acknowledgement, but the directory root did not take it .*re-run `ember shards directory ack-loss 1`/);
    expect((await w.facts()).acked).toBe(1);
    w.rt.s.down = "ack";
    w.rt.s.losses!.acked = 0; // a root that never took it
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/did not take it/);
    w.rt.s.down = null;
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
    expect(w.rt.s.losses).toMatchObject({ acked: 1 });
  });

  it("a newer loss recorded between the checks and the compare-and-set: the ack names its loss and fails", async () => {
    const w = await setup();
    await w.flip();
    w.reg.clock.ms = T0 + LEGACY_WAIT_MS;
    const exec = w.deps.exec;
    let raced = false;
    w.deps.exec = async (sql, ...p) => {
      if (!raced && /SET dir_loss_acked = \?/.test(sql)) {
        raced = true;
        await allocateLoss(exec, { project: P, env: E, incarnation: INC, cause: "root-reset:r9", kind: "bump", scope: "all", gen: 0, holder: null });
      }
      return exec(sql, ...p);
    };
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/loss 2 exists; acknowledge that one/);
    expect((await w.facts()).acked).toBe(0);
  });

  it("the root's losses the registry lacks (allocated before a registry was bound) are adopted first", async () => {
    const w = await setup();
    w.rt.s.losses = { since: 1, acked: 0, rows: [{ loss: 1, cause: "root-reset:r1", kind: "bump", scope: "all", gen: 0, at: T0, deployedAt: null, ackFast: false, rebuilt: true }] };
    w.reg.clock.ms = T0 + H;
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
    expect((await w.facts()).rows.map((r) => [r.loss, r.cause])).toEqual([[1, "root-reset:r1"]]);
    // Two allocators that gave one number to two causes: refused, never overwritten.
    w.rt.s.losses.rows.push({ loss: 1, cause: "root-reset:other", kind: "bump", scope: "all", gen: 0, at: T0, deployedAt: null, ackFast: false });
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/loss 1 is root-reset:r1 in the registry and root-reset:other in the directory root/);
  });

  it("a global environment records no loss: ack-loss refuses before any lock or root read", async () => {
    const w = await setup({ layout: "global" });
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/is not bucketed: it records no loss/);
    expect(w.rt.s.calls).toEqual([]);
    expect((await w.reg.exec("SELECT dir_op FROM environments"))[0]!.dir_op).toBeNull();
  });
});

describe("the bump rules: the shed rule (m10, CR3) and the holding period", () => {
  // The root's occupancy rebuild finished unless a test says otherwise (§4.5; review A B1 below).
  const bump = (over: Partial<LossRow> = {}): LossRow => ({ loss: 1, cause: "bump:1", kind: "bump", scope: "0,1", gen: 1, at: T0, deployedAt: T0, ackFast: false, rebuilt: true, ...over });
  const inputs = (over: Partial<LossInputs> = {}): LossInputs => ({
    now: T0 + 10 * H,
    versions: [{ id: "v1", dir: { ...bucketed, gen: 1 } }],
    t0: { at: T0, source: "history" },
    migration: { openedAt: T0 },
    w: () => 600_000,
    shed: new Map([[0, { n: 0, lastAt: T0, watch: "running" }], [1, { n: 0, lastAt: T0, watch: "running" }]]),
    n: 4,
    ...over,
  });

  it("every scope bucket needs a shed record; each holds max(2W, 90 min) after its last record", () => {
    expect(lossVerdict(bump(), inputs())).toMatchObject({ hard: [], wait: [] });
    // A missing record is a hard refusal, not a time condition: `--force` cannot waive it (5a-6, review A on #365, m1).
    expect(lossVerdict(bump(), inputs({ shed: new Map([[0, { n: 0, lastAt: T0, watch: "running" }]]) }))).toMatchObject({
      hard: ["bucket 1 holds no shed record for generation 1 yet (the progress read started its watch; re-run once it records one)"],
      wait: [],
    });
    // W = 10 min: the 90 min retry ceiling governs.
    const late = new Map<number, ShedRecord>([[0, { n: 2, lastAt: T0 + 9 * H, watch: "running" }], [1, { n: 0, lastAt: T0, watch: "running" }]]);
    const v = lossVerdict(bump(), inputs({ shed: late }));
    expect(v.wait).toEqual(["bucket 0: max(2W, 90 min) after its last re-registration record (until 2027-01-15T18:30:00.000Z)"]);
    expect(v.readyAt).toBe(T0 + 9 * H + RETRY_MAX_MS);
    // W = 1 h: 2W governs.
    expect(lossVerdict(bump(), inputs({ shed: late, w: () => H })).readyAt).toBe(T0 + 11 * H);
  });

  it("the holding period: t0 + 2 · max W over the scope", () => {
    expect(lossVerdict(bump(), inputs({ now: T0 + H, w: (b) => (b === 1 ? H : 600_000), shed: new Map([[0, null], [1, null]]) })).wait).toContain("2W after the holding period's start: active shards re-registered (until 2027-01-15T10:00:00.000Z)");
  });

  it("hard refusals: shed records unreadable (no shards-buckets), a bump never deployed, a version without the bump's generation", () => {
    expect(lossVerdict(bump(), inputs({ shed: null })).hard).toEqual(["the scope buckets' shed records cannot be read (a runtime without shards-buckets): a shed or failed re-registration would go unseen"]);
    expect(lossVerdict(bump({ deployedAt: null }), inputs()).hard).toEqual(["its bump (generation 1) never deployed"]);
    // Review A B1 (probe P1): every other condition met, a bump whose occupancy rebuild has not finished, or whose
    // state the root does not report, is refused (hard: `--force` does not waive it), as a root reset's is.
    expect(lossVerdict(bump({ rebuilt: false }), inputs())).toMatchObject({ hard: ["its occupancy rebuild has not finished (the directory root's alarm retries it)"], wait: [] });
    const unreported = bump();
    delete unreported.rebuilt;
    expect(lossVerdict(unreported, inputs())).toMatchObject({ hard: ["its occupancy rebuild's state is unknown (the directory root does not report it)"], wait: [] });
    expect(lossVerdict(bump(), inputs({ versions: [{ id: "v1", dir: { ...bucketed, gen: 0 } }] })).hard).toEqual(["active version v1 carries generation 0, not the bump's 1"]);
  });

  it("ack-loss reads the scope's shed records for the bump's generation (refused without them)", async () => {
    const w = await setup();
    // Deployed with v1's deploy (its dir_deployments row at T0 - 60 s).
    await allocateLoss(w.reg.exec, { project: P, env: E, incarnation: INC, cause: "bump:1", kind: "bump", scope: "0,1", gen: 1, holder: null, deployedAt: T0 - 60_000 });
    w.versions.set("v1", { ...bucketed, gen: 1 });
    w.reg.clock.ms = T0 + 5 * H;
    await expect(ackLossCommand(w.deps, 1, { force: true })).rejects.toThrow(/shed records cannot be read/);
    expect(w.shed.asked).toEqual([{ gen: 1, scope: [0, 1] }]);
    w.shed.records = new Map([[0, { n: 0, lastAt: T0, watch: "running" }]]);
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/bucket 1 holds no shed record/);
    await expect(ackLossCommand(w.deps, 1, { force: true })).rejects.toThrow(/cannot be acknowledged:\n {2}- loss 1: bucket 1 holds no shed record/);
    expect((await registryLosses(w.reg.exec, P, E, INC)).acked).toBe(0);
    w.shed.records.set(1, { n: 1, lastAt: T0 + 4 * H, watch: "running" });
    await expect(ackLossCommand(w.deps, 1)).rejects.toThrow(/bucket 1: max\(2W, 90 min\)/);
    w.reg.clock.ms = T0 + 4 * H + RETRY_MAX_MS;
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
  });

  it("W from EMBER_DIR_GEN's map, never below 600 s", () => {
    const w = windowOf(JSON.stringify({ all: [1, 300], b: { "2": [2, 3600] } }));
    expect([w(0), w(2)]).toEqual([600_000, 3_600_000]);
    expect(windowOf("not json")(0)).toBe(600_000);
  });

  it("holdingStart: the anchor unknown to the history falls back to dir_deployments; no anchor is unknown", () => {
    const history = { deployments: [{ at: 5, versions: ["v3"] }, { at: 3, versions: ["v2"] }, { at: 1, versions: ["v1"] }], order: new Map([["v1", 1], ["v2", 2], ["v3", 3]]) };
    expect(holdingStart({ anchor: { version: "v2", at: 2 }, history })).toEqual({ at: 3, source: "history" });
    // An anchor older than the listed versions: every listed version carries it; with no deployment of an unlisted one
    // in the history, the history shows no rollback and dir_deployments' time stands.
    expect(holdingStart({ anchor: { version: "v9", at: 2 }, history })).toEqual({ at: 2, source: "dir_deployments" });
    // ... but a deployment of an unlisted (older) version is a rollback: t0 is the deployment after it (review A on
    // #365, m2), whatever order the API lists the deployments in.
    const rolled = { ...history, deployments: [{ at: 1, versions: ["v1"] }, { at: 7, versions: ["v3"] }, { at: 4, versions: ["v0"] }, { at: 5, versions: ["v2", "v3"] }] };
    expect(holdingStart({ anchor: { version: "v9", at: 2 }, history: rolled })).toEqual({ at: 5, source: "history-window" });
    expect(holdingStart({ anchor: { version: "v2", at: 2 }, history: { ...history, deployments: [...history.deployments].reverse() } })).toEqual({ at: 3, source: "history" });
    expect(holdingStart({ anchor: null, history })).toMatchObject({ at: null });
    expect(holdingStart({ anchor: { version: "v3", at: 4 }, history: { ...history, deployments: [{ at: 6, versions: ["v1"] }, ...history.deployments] } })).toMatchObject({ at: null, source: "history" });
  });
});

describe("the conservative-loss rule (M3, Y5) and ack_fast (BB5)", () => {
  const reset = (over: Partial<LossRow> = {}): LossRow => ({ loss: 1, cause: "root-reset:r1", kind: "bump", scope: "all", gen: 0, at: T0, deployedAt: null, ackFast: false, ...over });
  const x = (now: number): LossInputs => ({ now, versions: [{ id: "v1", dir: bucketed }], t0: { at: null, source: null }, migration: { openedAt: null }, w: () => 600_000, shed: null, n: 4 });

  it("the rebuild must have finished; then at + 2W, unless the loss is conservative and refined new (no wait, flagged fast)", () => {
    expect(lossVerdict(reset(), x(T0 + H)).hard).toEqual(["its occupancy rebuild's state is unknown (the directory root does not report it)"]);
    expect(lossVerdict(reset({ rebuilt: false }), x(T0 + H)).hard).toEqual(["its occupancy rebuild has not finished"]);
    expect(lossVerdict(reset({ rebuilt: true }), x(T0 + 60_000))).toMatchObject({ hard: [], wait: ["2W after the reset: shards the root could not vouch for re-registered (until 2027-01-15T08:20:00.000Z)"], fast: true });
    expect(lossVerdict(reset({ rebuilt: true, conservative: true, refined: "reset" }), x(T0 + 60_000)).wait).toHaveLength(1);
    expect(lossVerdict(reset({ rebuilt: true, conservative: true, refined: "new" }), x(T0 + 60_000))).toMatchObject({ hard: [], wait: [], fast: true });
    expect(lossVerdict(reset({ rebuilt: true, conservative: true, refined: "new" }), x(T0 + H))).toMatchObject({ fast: false });
  });

  it("ack-loss stores ack_fast on the loss's row and re-sends the stored flag, never one recomputed", async () => {
    const w = await setup();
    w.rt.s.losses = { since: 1, acked: 0, rows: [{ loss: 1, cause: "root-reset:r1", kind: "bump", scope: "all", gen: 0, at: T0, deployedAt: null, ackFast: false, rebuilt: true, conservative: true, refined: "new" }] };
    w.reg.clock.ms = T0 + 60_000;
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
    expect(await w.reg.exec("SELECT ack_fast FROM dir_losses")).toEqual([{ ack_fast: 1 }]);
    expect(w.rt.s.acks).toEqual([{ loss: 1, fast: true }]);
    expect(w.log).toContain(`${P}/${E}: loss 1 acknowledged (before the 2W wait: ack_fast)`);
    w.reg.clock.ms = T0 + 10 * H;
    expect(await ackLossCommand(w.deps, 1)).toBe(1);
    expect(w.rt.s.acks).toEqual([{ loss: 1, fast: true }, { loss: 1, fast: true }]);
  });
});

describe("the root re-send (BB5): every new-CLI registry writer that finds the root behind", () => {
  it("sends the losses the root lacks and the latest ack with its stored flag; nothing when it is level, nothing to read without a loss", async () => {
    const w = await setup();
    const sync = () => syncRootLosses({ exec: w.reg.exec, project: P, env: E, incarnation: INC, admin: w.rt.admin });
    expect(await sync()).toEqual({ records: 0, ack: null });
    expect(w.rt.s.calls).toEqual([]); // no loss and no ack: the root is not even read
    await w.flip();
    await w.reg.exec("UPDATE dir_losses SET ack_fast = 1");
    await w.reg.exec("UPDATE environments SET dir_loss_acked = 1");
    const lines: string[] = [];
    expect(await syncRootLosses({ exec: w.reg.exec, project: P, env: E, incarnation: INC, admin: w.rt.admin, log: (l) => lines.push(l) })).toEqual({ records: 1, ack: 1 });
    expect(w.rt.s.records).toEqual([`flip:${INC}`]);
    expect(w.rt.s.acks).toEqual([{ loss: 1, fast: true }]);
    expect(lines).toEqual(["  directory root: 1 loss record(s) and the ack of loss 1 re-sent (it was behind the registry)"]);
    expect(await sync()).toEqual({ records: 0, ack: null });
    expect(w.rt.s.acks).toHaveLength(1);
  });
});

describe("the archive scrub's refusals (§4.4 layer 1, I8)", () => {
  const none = { since: 0, acked: 0, rows: [] };
  const row = (over: Partial<LossRow>): LossRow => ({ loss: 1, cause: `flip:${INC}`, kind: "legacy", scope: "all", gen: null, at: T0, deployedAt: null, ackFast: false, ...over });

  it("a global environment: never, whatever it is handed", () => {
    expect(scrubRefusals({ layout: "global", losses: { since: 1, acked: 0, rows: [row({})] }, quarantined: 3, catalog: ["org:�"] })).toEqual([]);
  });

  it("any loss, acknowledged or not; a quarantined name; an unchecked name; a pending root reset", () => {
    expect(scrubRefusals({ layout: "buckets", losses: none, quarantined: 0, catalog: ["org:a"] })).toEqual([]);
    expect(scrubRefusals({ layout: "buckets", losses: { since: 1, acked: 1, rows: [row({})] }, quarantined: 0, catalog: [] })).toEqual([`the directory recorded loss(es) 1 (flip:${INC}): shards may be missing from the list, acknowledged or not`]);
    expect(scrubRefusals({ layout: "buckets", losses: { since: 2, acked: 0, rows: [] }, quarantined: 0, catalog: [] })[0]).toMatch(/loss\(es\) 2:/);
    expect(scrubRefusals({ layout: "buckets", losses: none, quarantined: 2, catalog: [] })).toEqual(["2 name(s) are quarantined in the registry (`ember shards directory status --quarantine`)"]);
    expect(scrubRefusals({ layout: "buckets", losses: none, quarantined: 0, catalog: ["org:a", "org:�x"] })).toEqual(['1 listed shard name(s) are unchecked (a lone surrogate canonicalized to U+FFFD may not route to its shard): "org:�x"']);
    expect(scrubRefusals({ layout: "buckets", losses: none, quarantined: 0, catalog: [], pending: "root-reset:r3" })).toEqual(["a root-reset loss is pending (root-reset:r3)"]);
  });

  it("Y5: a conservative root-reset loss refined new and acknowledged is the one exception (once 6b′ reports the refinement)", () => {
    const y5 = row({ cause: "root-reset:r1", kind: "bump", gen: 0, conservative: true, refined: "new" });
    expect(scrubRefusals({ layout: "buckets", losses: { since: 1, acked: 1, rows: [y5] }, quarantined: 0, catalog: [] })).toEqual([]);
    expect(scrubRefusals({ layout: "buckets", losses: { since: 1, acked: 0, rows: [y5] }, quarantined: 0, catalog: [] })).toHaveLength(1);
    expect(scrubRefusals({ layout: "buckets", losses: { since: 1, acked: 1, rows: [{ ...y5, refined: "reset" }] }, quarantined: 0, catalog: [] })).toHaveLength(1);
    expect(scrubRefusals({ layout: "buckets", losses: { since: 1, acked: 1, rows: [{ ...y5, cause: "root-reset-evidence:r1" }] }, quarantined: 0, catalog: [] })).toHaveLength(1);
  });

  it("scrubFacts: the registry's losses merged with the root's and the quarantine list; a global environment reads no root", async () => {
    const g = await setup({ layout: "global" });
    expect(await scrubFacts(g.reg.exec, P, E, g.rt.admin)).toEqual({ layout: "global", losses: { since: 0, acked: 0, rows: [] }, quarantined: 0 });
    expect(g.rt.s.calls).toEqual([]);
    const w = await setup();
    await w.flip();
    await w.reg.exec("UPDATE environments SET dir_migrate = json_set(dir_migrate, '$.quarantined', json('[{\"shard\":\"bad name\",\"rowId\":3,\"registeredAt\":1}]'))");
    w.rt.s.losses = { since: 2, acked: 1, rows: [{ loss: 2, cause: "root-reset:r1", kind: "bump", scope: "all", gen: 0, at: T0, deployedAt: null, ackFast: false }] };
    const f = await scrubFacts(w.reg.exec, P, E, w.rt.admin);
    expect(f).toMatchObject({ layout: "buckets", quarantined: 1, losses: { since: 2, acked: 1 } });
    expect(f.losses.rows.map((r) => r.cause)).toEqual([`flip:${INC}`, "root-reset:r1"]);
  });
});
